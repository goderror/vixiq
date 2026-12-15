// 公共 DOM 查询、文本转义和格式化。
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function fmtSize(bytes) {
    if (bytes == null || isNaN(bytes) || bytes < 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1073741824) return (bytes / 1048576).toFixed(2) + ' MB';
    return (bytes / 1073741824).toFixed(2) + ' GB';
  }

  function fmtTime(iso) {
    if (!iso) return '';
    return String(iso).replace('T', ' ').slice(0, 19).replace(/-/g, '/');
  }

  function opById(sel) {
    if (!sel) return null;
    if (typeof sel === 'object') return sel;
    const s = String(sel);
    return document.getElementById(s.charAt(0) === '#' ? s.slice(1) : s);
  }

  window.VixiqUtils = { $, $$, esc, fmtSize, fmtTime, opById };
})();
