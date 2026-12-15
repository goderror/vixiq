(function () {
  'use strict';

  function create({
    $, api, toast, opProgressHtml, opRevealProgressIn, opProgressPaint,
  }) {
    // ===== 🖼 壁纸库  从图库按规则生成壁纸 =====
    // 规则在 core/wallpaper_lib.py (尺寸 + 比例两道门槛, 原样复制不缩放不裁剪)。上千行判定
    // 加上几百 MB 的复制, 放在请求里等不起 → 后端后台线程跑, 这里轮询进度。
    // 进度接设置卡片里的共用控件: 先流动「读取图库候选」, 拿到总数后按「已检查 N／M 张」,
    // 最后一张检查完到登记结束之间显示「正在登记壁纸」。
    let wallLibTimer = null;
    let _wallLibGen = 0;          // 当前有效状态链; 停止/完成/新任务后旧回包一律失效
    let _wallLibInFlight = false;
    let _wallLibStarting = false;
    let _wallLibLast = null;

    function setWallLibBtnBusy(busy) {
      const btn = $('#wall-lib-run');
      if (btn) btn.disabled = !!busy;
    }

    function ensureWallLibTaskControls() {
      const host = $('#wall-lib-progress');
      if (!host) return null;
      if (host.dataset.ready !== '1') {
        host.innerHTML = opProgressHtml('wall-lib-flow', {
            mode: 'flow', text: '正在读取图库候选…' }) +
          opProgressHtml('wall-lib-count', {
            mode: 'count', label: '从图库生成壁纸',
            text: '已检查 0／0 张', hidden: true });
        host.dataset.ready = '1';
      }
      return host;
    }

    // 每次新任务重新走约 300ms 出现阈值: 上一轮留下的 op-shown 不能让快速完成闪一下
    function resetWallLibReveal() {
      const host = $('#wall-lib-progress');
      if (!host) return;
      if (host.querySelectorAll) {
        host.querySelectorAll('.op-progress').forEach(el => {
          el.classList.remove('op-fade-in', 'op-shown');
          delete el.dataset.opReveal;
        });
      }
      opRevealProgressIn(host);
    }

    function paintWallLibTask(d) {
      _wallLibLast = d || null;
      const area = $('#wall-lib-task');
      const st = $('#wall-lib-state');
      const running = !!(d && d.status === 'running');
      if (!running) {
        if (area) area.classList.add('hidden');
        setWallLibBtnBusy(false);
        return;
      }
      if (area) area.classList.remove('hidden');
      setWallLibBtnBusy(true);
      ensureWallLibTaskControls();
      const total = Number(d.total || 0);
      const done = Math.min(Number(d.done || 0), total || Number(d.done || 0));
      const counting = total > 0;
      const registering = counting && done >= total;
      const stage = registering ? '登记壁纸' : (counting ? '检查图片' : '读取图库候选');
      opProgressPaint('wall-lib-flow', {
        mode: 'flow', hidden: counting, stage,
        text: registering ? '正在登记壁纸…'
          : (counting ? '正在检查图片…' : '正在读取图库候选…'),
      });
      opProgressPaint('wall-lib-count', {
        mode: 'count', hidden: !counting, done, total,
        label: '从图库生成壁纸', stage,
        text: `已检查 ${done}／${total} 张`,
      });
      if (st) st.textContent = registering ? '正在登记壁纸…' : '正在生成…';
    }

    function wallLibResultText(res) {
      if (!res) return '还没生成过';
      const scanned = Number(res.scanned || 0);
      const added = Number(res.added || 0);
      const exist = Number(res.skipped_exist || 0);
      if (!scanned) return '图库没有可参与生成的图片';
      const drop = [];
      if (res.skipped_size) drop.push('尺寸不合 ' + res.skipped_size);
      if (res.skipped_ratio) drop.push('比例不合 ' + res.skipped_ratio);
      if (res.skipped_ext) drop.push('格式不支持 ' + res.skipped_ext);
      let s = `已检查 ${scanned} 张：已生成 ${added} 张，已存在 ${exist} 张`;
      if (!Number(res.passed || 0)) {
        s += '；没有符合条件的图片' + (drop.length ? `（${drop.join('、')}）` : '');
      } else {
        if (drop.length) s += '；筛掉：' + drop.join('、');
        if (res.missing) s += `；文件已不在 ${res.missing} 张`;
        const errors = Array.isArray(res.errors) ? res.errors : [];
        const failed = Number(res.failed != null ? res.failed : errors.length);
        if (failed) {
          s += `；失败 ${failed} 项` + (errors[0] ? `（${errors[0]}）` : '');
        }
      }
      if (res.elapsed != null) s += `；用时 ${res.elapsed}s`;
      return s;
    }

    function wallLibPaint(d) {
      const st = $('#wall-lib-state');
      if (!st) return;
      if (d && d.status === 'running') return;   // 运行态由 paintWallLibTask 画
      if (d && d.status === 'error') {
        st.textContent = '生成失败：' + (d.error || '未知错误');
        return;
      }
      st.textContent = wallLibResultText(d && d.result);
    }

    function stopWallLibPolling() {
      // 先作废当前链: 已发出的请求即使晚到也不能再动按钮/进度/结果
      _wallLibGen += 1;
      if (wallLibTimer) { clearTimeout(wallLibTimer); wallLibTimer = null; }
      _wallLibInFlight = false;
    }

    function startWallLibPolling() {
      if (wallLibTimer || _wallLibInFlight) return;
      const gen = ++_wallLibGen;
      const tick = async () => {
        wallLibTimer = null;
        if (gen !== _wallLibGen) return;
        _wallLibInFlight = true;
        let d = null;
        try { d = await api('/api/wallpaper/lib'); }
        catch (e) {
          if (gen !== _wallLibGen) return;   // 旧链回包: 连在途标记也不能碰
          _wallLibInFlight = false;
          // 短暂读取失败: 保留最后有效进度, 稍后再查
          wallLibTimer = setTimeout(tick, 600);
          return;
        }
        if (gen !== _wallLibGen) return;     // 迟到回包: 已停止或已换任务
        _wallLibInFlight = false;
        if (!d) {
          wallLibTimer = setTimeout(tick, 600);
          return;
        }
        paintWallLibTask(d);
        if (d.status === 'running') {
          wallLibTimer = setTimeout(tick, 600);
          return;
        }
        // 终态: 停掉本条链, 结果到此稳定
        stopWallLibPolling();
        wallLibPaint(d);
      };
      tick();
    }

    async function loadWallLib(force) {
      const st = $('#wall-lib-state');
      if (!st) return;
      // 已有查询链/启动请求时直接复用, 不另发一条独立请求 (启动流程 finished 后可强制读一次)
      if (!force && (_wallLibStarting || wallLibTimer || _wallLibInFlight)) return;
      const gen = ++_wallLibGen;
      _wallLibInFlight = true;
      let d = null;
      try { d = await api('/api/wallpaper/lib'); }
      catch (e) {
        if (gen !== _wallLibGen) return;
        _wallLibInFlight = false;
        // 已在跟踪的运行任务保留最后进度; 没有任务时才如实说读取失败
        if (!(_wallLibLast && _wallLibLast.status === 'running')) {
          st.textContent = '读取失败: ' + (e.message || e);
        }
        return;
      }
      if (gen !== _wallLibGen) return;
      _wallLibInFlight = false;
      paintWallLibTask(d);
      wallLibPaint(d);
      if (d && d.status === 'running') startWallLibPolling();
    }

    async function runWallLib() {
      if (_wallLibStarting || (_wallLibLast && _wallLibLast.status === 'running')) return;
      // 新任务开始: 旧链与已发出的旧请求全部作废
      stopWallLibPolling();
      _wallLibStarting = true;
      setWallLibBtnBusy(true);
      const st = $('#wall-lib-state');
      if (st) st.textContent = '正在生成…';
      const area = $('#wall-lib-task');
      if (area) area.classList.remove('hidden');
      ensureWallLibTaskControls();
      resetWallLibReveal();
      opProgressPaint('wall-lib-flow', {
        mode: 'flow', hidden: false, stage: '读取图库候选',
        text: '正在读取图库候选…',
      });
      opProgressPaint('wall-lib-count', { mode: 'count', hidden: true });
      try {
        const r = await api('/api/wallpaper/lib/scan', { method: 'POST' });
        // 服务端出错时 api() 因为拿得到 JSON 而**不会抛**, 只返回 {ok:false, error} ——
        // 必须显式判 ok, 否则会把错误体当成功 (与 pickWallDir 同一个坑)。
        if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
        if (!r.already) toast('开始扫描图库，可先做别的事', 'ok');
        if (r.task) paintWallLibTask(r.task);
        if (r.task && r.task.status === 'running') startWallLibPolling();
        else await loadWallLib(true);
      } catch (e) {
        stopWallLibPolling();
        _wallLibLast = null;
        if (area) area.classList.add('hidden');
        if (st) st.textContent = '生成失败：' + (e.message || e);
        toast('生成失败: ' + (e.message || e), 'err');
      } finally {
        _wallLibStarting = false;
        if (!(_wallLibLast && _wallLibLast.status === 'running')) setWallLibBtnBusy(false);
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#wall-lib-run').addEventListener('click', () => runWallLib());
    }

    return { bind, loadWallLib };
  }

  window.VixiqWallpaperLibrary = { create };
})();
