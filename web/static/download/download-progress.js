(function () {
  'use strict';

  function create({
    $, esc, refreshCart,
  }) {
    let hideTimer = null;
    const progress = new Map();

    function itemNoteHtml(label, note, cls) {
      // 下载队列行保留失败/部分失败详情 (含「旧图尚未恢复」与备份路径), 点「详情」展开。
      return `<details class="cart-note ${cls}"><summary>${label}`
        + `<span class="cart-note-hint">详情</span></summary>`
        + `<div class="cart-note-body">${esc(note)}</div></details>`;
    }

    function progressCell(itemId, status, note) {
      if (status === 'done') return note ? itemNoteHtml('✓ 完成', note, 'done') : '✓ 完成';
      if (status === 'failed') return note ? itemNoteHtml('✖ 失败', note, 'failed') : '✖ 失败';
      if (status === 'running') return `<span style="color:var(--accent)">进行中…</span>`;
      return '—';
    }

    function updateOverallProgress(cur, total, status) {
      clearTimeout(hideTimer);
      const wrap = $('#dl-progress-wrap');
      wrap.classList.remove('hidden');
      const pct = total ? Math.round(cur / total * 100) : 0;
      $('#dl-progress-bar').innerHTML = `<div style="width:${pct}%"></div>`;
      $('#dl-progress-text').textContent = `${cur}/${total} ${status || ''}`;
      if (total && cur >= total) {
        hideTimer = setTimeout(() => { wrap.classList.add('hidden'); refreshCart(); }, 2500);
      }
    }

    function updateItemProgress(itemId, cur, total, status) {
      const key = String(itemId);
      if (/^(完成|失败|ok$|done$|failed$)/.test(String(status))) progress.delete(key);
      else progress.set(key, { cur, total, status });
      paintItem(itemId, cur, total, status);
    }

    function paintItem(itemId, cur, total, status) {
      const cell = $('#cart-prog-' + itemId);
      if (!cell) return;
      const s = String(status == null ? '' : status);
      // 最终结果带详情: "失败：<详情>" / "完成：<部分页失败详情>" —— 行内可展开。
      const detail = /^(?:失败|完成)：/.test(s) ? s.slice(3) : '';
      if (detail) {
        const failed = s.startsWith('失败');
        cell.classList.add('has-note');
        cell.innerHTML = itemNoteHtml(failed ? '✖ 失败' : '✓ 完成', detail,
                                      failed ? 'failed' : 'done');
      } else {
        cell.classList.remove('has-note');
        if (s === '完成' || s === 'ok' || s === 'done') cell.textContent = '✓ 完成';
        else if (s === '失败' || s === 'failed') cell.textContent = '✖ 失败';
        else {
          // 纯阶段信号 (如「正在合成动图」) 不伪造百分比, 用与共用进度一致的流动样式呈现
          if (/^正在/.test(s)) {
            cell.innerHTML = '<div class="cart-flow"><div class="op-track flow">'
              + '<div class="op-fill"></div></div><span>' + esc(s) + '</span></div>';
          } else {
            const pct = total ? Math.round(cur / total * 100) : 0;
            cell.textContent = `${pct}% (${cur}/${total}) ${s}`;
          }
        }
      }
      // 同步更新状态列
      const row = $('#cart-row-' + itemId);
      if (row) {
        const st = row.querySelector('.tag-state');
        if (st) {
          if (s === '完成' || s === 'ok' || s === 'done' || s.startsWith('完成：')) {
            st.className = 'tag-state done'; st.textContent = '✓ 完成';
          } else if (s === '失败' || s === 'failed' || s.startsWith('失败：')) {
            st.className = 'tag-state failed'; st.textContent = '✖ 失败';
          } else {
            st.className = 'tag-state running'; st.textContent = '进行中';
          }
        }
      }
    }

    // 筛选、排序和列表重画后，恢复正在下载的行内进度。
    function restore(items) {
      const active = new Set(items.filter(it => it.status === 'running').map(it => String(it.id)));
      progress.forEach((value, id) => {
        if (!active.has(id)) progress.delete(id);
        else paintItem(id, value.cur, value.total, value.status);
      });
    }

    function reset() {
      clearTimeout(hideTimer);
      progress.clear();
      $('#dl-progress-wrap').classList.add('hidden');
    }

    return { progressCell, updateOverallProgress, updateItemProgress, restore, reset };
  }

  window.VixiqDownloadProgress = { create };
})();
