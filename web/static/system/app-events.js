(function () {
  'use strict';

  function create({
    updateOverallProgress, updateItemProgress, onDirty, showExitMask, appendLog,
  }) {
    // ============ SSE 实时事件 ============
    function handleEvent(ev) {
      switch (ev.type) {
        case 'log':
          appendLog(ev.level || 'info', ev.msg || '');
          break;
        case 'cart_progress':
          // 总进度条只认「任务条数」口径 (后端 run_cart 发)。页级的 'progress' 事件
          // (爬虫每下一页发一次, total 是作品的页数) 不再驱动它 —— 否则批量下载时
          // 第一个作品下完就把条子冲到 100% 再跳回来, 看着像摆设。
          // 页级进度仍走 item_progress 喂行内「进度」那一格。
          updateOverallProgress(ev.cur, ev.total, ev.status);
          break;
        case 'item_progress':
          updateItemProgress(ev.item_id, ev.cur, ev.total, ev.status);
          break;
        case 'dirty':
          // 🔔 事件驱动刷新: 后端登记"哪些数据域变了" → 只刷新对应视图 (见 SCOPE_REFRESH)
          if (typeof onDirty === 'function') onDirty(ev);
          break;
        case 'app_quit':
          // 其他标签页收到退出广播: 各自弹遮罩 + 尝试关闭, 一次退出全部关闭
          showExitMask();
          break;
        case 'app_focus':
          // 桌面双击 exe 时单实例进程发来「激活窗口」: 把本标签页/窗口带到前台
          // (window.focus 尽量唤起窗口; 标题短暂闪烁提示已激活)
          try { if (document.hasFocus && !document.hasFocus()) window.focus(); } catch (_) {}
          activateTabByFocus();
          break;
        default:
          // 自定义事件: 忽略未知类型, 兼容扩展
          break;
      }
    }

    // 收到「激活窗口」(桌面双击 exe) 时的响应: 尽力唤起本标签页, 标题闪烁 3 下提示已激活
    // 用全局 timer 句柄: 连续双击多次 exe 时先清掉上一个闪烁, 不会两个定时器抢改标题
    let timer = null;
    let title;

    function stopBlink() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
      document.title = title;
    }

    function activateTabByFocus() {
      stopBlink();
      if (!document.hidden) return;
      title = document.title;
      let n = 0;
      timer = setInterval(() => {
        document.title = (n++ % 2 === 0) ? '✦ 已激活 — ' + title : title;
        if (n >= 6) stopBlink();
      }, 350);
    }

    return { handleEvent, stopBlink };
  }

  window.VixiqAppEvents = { create };
})();
