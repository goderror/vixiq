(function () {
  'use strict';

  function create({
    $, toast, runWithProgress, api, apiErr, refreshCart, setLastAction, libSelectedDownloads,
    librarySelection, syncLibSelUI, closeLibRedownload, getCheckItems,
  }) {
    // ♻ 重下修复: 用官方源【覆盖】重下选定作品 (旧文件自动备份为 .bak)。
    //   与「加入下载」的差别只在意图显式声明 —— 这个动作永远覆盖, 所以批量也没有"该覆盖还是跳过"的歧义。
    //   批量按钮 / 体检报告的缺失·损坏分组 / 单作品入口都走这一个函数。
    async function repairWorks(ids, label, onAccepted) {
      const pixivIds = [...new Set((ids || []).map(x => String(x).trim()).filter(a => /^\d+$/.test(a)))];
      if (!pixivIds.length) {
        toast('没有可重下的 pixiv 作品（其他来源/合并产物没有官方源）', 'err'); return false;
      }
      if (!confirm(`♻ 重下修复 ${pixivIds.length} 个作品？\n\n`
        + `· 会用 pixiv 官方源【覆盖】本地文件（内容以官方当前版本为准）\n`
        + `· 被覆盖的旧文件自动备份为 .bak，可在「💾 备份」里对比后一键恢复\n`
        + `· 只跑这几个作品，不影响下载队列里的其他任务`
        + (label ? `\n\n范围：${label}` : ''))) return false;
      const ctl = await runWithProgress({
        key: 'repair-works', host: '#op-progress-host',
        label: '重下修复', unit: '个', scanText: '正在备份旧文件并加入下载队列…',
        request: {
          run: () => api('/api/cart/repair', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: pixivIds }) }),
          timeout: 180000,
          validate: r => apiErr(r),
        },
        onDone: (r) => {
          const skipped = Array.isArray(r.skipped) ? r.skipped : [];
          // 备份/登记失败会被后端整件跳过 (code === 'backup_failed')：既没重下也没备份,
          // 不能并进普通「跳过」含糊带过, 也不能在没有 added 时谎称成功。
          const backupFailed = skipped.filter(s => s && s.code === 'backup_failed');
          const otherSkipped = skipped.filter(s => !s || s.code !== 'backup_failed');
          const parts = [];
          if (r.added) {
            parts.push(`已开始覆盖重下 ${r.added} 个` +
              (r.backed_up ? `（旧文件已备份 ${r.backed_up} 张）` : ''));
          }
          if (r.in_queue) parts.push(`已在下载列表 ${r.in_queue} 个（跳过）`);
          if (otherSkipped.length) parts.push(`其他跳过 ${otherSkipped.length} 个`);
          if (backupFailed.length) {
            const first = backupFailed[0] || {};
            const firstId = first.artwork_id == null ? '' : String(first.artwork_id);
            // reason 是异常文本, 只作纯文本拼接 (toast), 不插入 HTML
            const firstReason = String(first.reason || '').slice(0, 120);
            parts.push(`⚠ ${backupFailed.length} 件因无法安全备份未重下（`
              + (firstId ? `首件 #${firstId}` : '首件未知')
              + (firstReason ? `, 原因: ${firstReason}` : '') + '）');
            console.warn('[重下修复] 备份失败未重下', backupFailed);
          }
          if (otherSkipped.length) console.warn('[重下修复] 其他跳过明细', otherSkipped);
          const tail = r.added ? '，进度见「下载任务」页' : '';
          if (backupFailed.length) {
            toast((r.added ? '♻ ' : '⚠ ') + parts.join('，') + tail, r.added ? 'info' : 'err');
          } else {
            toast((r.added ? '♻ ' : '✓ ') + (parts.join('，') || '没有可重下的作品') + tail,
              r.added ? 'ok' : 'info');
          }
          if (r.added && onAccepted) onAccepted(skipped);
          refreshCart();
          if (r.added) setLastAction('library', [], '刚重下修复的作品');
        },
        onError: (e) => toast('重下修复失败: ' + e.message, 'err'),
      });
      return !!(ctl && ctl.result && ctl.result.added);
    }

    // 单作品入口 (编辑弹窗里那行)
    function repairOneWork(aid) {
      if (!/^\d+$/.test(String(aid))) { toast('非 pixiv 作品，没有官方源可重下', 'err'); return; }
      return repairWorks([aid], `作品 ${aid}`);
    }

    // 体检报告里「⚠ 文件丢失」「💥 损坏图片」两组的批量入口
    function chkRepairGroup(type) {
      const ids = (getCheckItems())
        .filter(x => x.type === type && x.artwork_id).map(x => String(x.artwork_id));
      return repairWorks(ids, type === 'corrupt' ? '体检报告 · 损坏图片' : '体检报告 · 文件丢失');
    }

    // 从图库选中项触发 (批量操作行的「♻ 重下修复」)
    async function libBatchRepair() {
      const works = libSelectedDownloads();
      if (!works.length) return;
      const ids = works.map(w => String(w.artwork_id));
      const keys = librarySelection.keys();
      return repairWorks(ids, `图库选中 ${works.length} 个 Pixiv 作品`, skipped => {
        // 请求返回时保留后来勾选的页、非 Pixiv 作品以及未通过预检的目标。
        const accepted = new Set(ids);
        for (const item of skipped) {
          if (item) accepted.delete(String(item.artwork_id));
        }
        keys.forEach(key => {
          if (accepted.has(String(key).split('|')[0])) librarySelection.remove(key);
        });
        syncLibSelUI();
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-batch-repair').addEventListener('click', () => { closeLibRedownload(); libBatchRepair(); });
    }

    return {
      repairWorks, repairOneWork, chkRepairGroup, libBatchRepair, bind,
    };
  }

  window.VixiqLibraryRepair = { create };
})();
