(function () {
  'use strict';

  function create({
    $, api, toast, loadTempCleanTask,
  }) {
    // ===== 壁纸夹  「上一张/下一张/幻灯片」的候选目录 =====
    // 未设置 = 跟随当前桌面壁纸所在文件夹 (老口径); 设置了就听用户的。存到 paths.wallpaper_dir。
    // 目录**只能由服务端弹系统对话框选** —— 浏览器拿不到用户选中目录的绝对路径
    // (<input webkitdirectory> 只给相对路径), 所以只能由服务端弹原生对话框。
    // 早期版本是手打路径 + 保存按钮, 点了常常没反应, 已整体替换。
    async function loadWallDir() {
      const inp = $('#wall-dir-input'), st = $('#wall-dir-state'), clr = $('#wall-dir-clear');
      if (!inp) return;
      try {
        const seq = ++wallSeq;
        const r = await api('/api/wallpaper/dir');
        if (seq !== wallSeq) return;
        inp.value = r.dir || '';
        if (clr) clr.hidden = !r.dir;      // 没设置过就没有可清除的东西, 不留一个点了没事发生的键
        if (st) st.textContent = r.effective || '（当前没有壁纸，读不到目录）';
      } catch (e) {
        if (st) st.textContent = '读取失败: ' + (e.message || e);
      }
    }

    async function pickWallDir() {
      const btn = $('#wall-dir-pick');
      if (btn) btn.disabled = true;
      // 这个请求会一直挂着, 直到用户在那个系统对话框里选完或取消。先给一句反馈,
      // 否则对话框要是弹在别的窗口后面, 看着就是点了没反应。
      toast('已打开系统「选择文件夹」窗口，请在弹出的窗口中选择', 'ok');
      try {
        const r = await api('/api/wallpaper/dir/pick', { method: 'POST' });
        if (r && r.cancelled) return;      // 取消: 静默, 不要把「什么都没做」包装成一句提示
        // 服务端出错时 api() 因为拿得到 JSON 而**不会抛**, 只返回 {ok:false, error} ——
        // 必须显式判 ok, 否则会把错误体当成功往下走, 拿着 undefined 把输入框清空、
        // 还弹一句「壁纸夹已设为 」(2026-09-26 真机: 端点 500, 用户看到的就是「反而清空了」)。
        if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
        ++wallSeq;
        const inp = $('#wall-dir-input'), st = $('#wall-dir-state'), clr = $('#wall-dir-clear');
        if (inp) inp.value = r.dir || '';
        if (clr) clr.hidden = !r.dir;
        if (st) st.textContent = r.effective || '（当前没有壁纸，读不到目录）';
        toast('壁纸夹已设为 ' + (r.dir || ''), 'ok');
      } catch (e) { toast('选择文件夹失败: ' + (e.message || e), 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    // ===== 📁 路径 (所有路径都要有设置入口),
    //       以及数据/配置/缓存不占系统盘) =====
    // 按「体积 × 增量」分层: 图片单独可指定(大且会涨, 建议非系统盘) / 数据根(数据库+日志+缩略图,
    // 默认随程序目录, 也可整根搬) / 临时目录(可一键清)。选目录只能由服务端弹系统对话框 ——
    // 浏览器拿不到选中目录的绝对路径。改动**要重启**才生效 (utils/paths 有进程内缓存,
    // SQLite 连接也已建好), 所以每处都带一句「重启 Vixiq 后生效」。
    let pathsState = {};
    let pathsSeq = 0;
    let wallSeq = 0;

    async function readPaths() {
      const seq = ++pathsSeq;
      const r = await api('/api/paths');
      if (seq !== pathsSeq) return;
      if (!r?.effective) throw new Error(r?.error || '目录信息不完整');
      pathsState = r;
      paintPaths();
      return r;
    }

    function applyPaths(r) {
      ++pathsSeq;
      pathsState = r;
      paintPaths();
    }
    // 三处可改目录 → 输入框/清除钮/配置键/中文名, 一处定义三处复用
    const PATH_EDITABLE = {
      img:  { input: 'path-img-input',  clear: 'path-img-clear',  key: 'img_subdir',         label: '图片目录' },
      data: { input: 'path-data-input', clear: 'path-data-clear', key: 'data_root_override', label: '数据目录' },
      temp: { input: 'path-temp-input', clear: 'path-temp-clear', key: 'temp_root_override', label: '临时目录' },
    };

    async function loadPaths() {
      // 切页/刷新回来时凭会话任务号接回临时目录清理(读取失败也要接回, 进度区独立)
      void loadTempCleanTask();
      try { return await readPaths(); }
      catch (e) {
        const box = $('#path-positions');
        if (box) box.textContent = '读取失败: ' + (e.message || e);
      }
    }

    function paintPaths() {
      const saved = pathsState.saved || {}, eff = pathsState.effective || {},
            sz = pathsState.sizes || {};
      const mbHint = (v) => (v == null ? '' : '（' + v + ' MB）');
      Object.values(PATH_EDITABLE).forEach((it) => {
        const inp = $('#' + it.input), clr = $('#' + it.clear);
        const v = saved[it.key] || '';
        if (inp) inp.value = v;
        if (clr) clr.hidden = !v;      // 没设置过就没有可清除的东西
      });
      const box = $('#path-positions');
      if (!box) return;
      if (!eff.data_root) { box.textContent = '读取失败'; return; }
      const wp = eff.wallpaper_dir || '';
      box.textContent = [
        ['图片目录', eff.img + mbHint(sz.img)],
        ['数据目录', eff.data_root],
        ['数据库', eff.db + mbHint(sz.db)],
        ['日志目录', eff.logs],
        ['缩略图', eff.thumbs + mbHint(sz.thumbs)],
        ['反搜特征库', eff.feature_db + mbHint(sz.feature_db)],
        ['临时目录', eff.temp_root + mbHint(sz.temp)],
        ['壁纸夹', wp || '（未设置，跟随当前壁纸所在文件夹）'],
        ['配置文件', eff.config_file],
        ['程序目录', eff.install_root],
        ['内置资源', eff.resource_root],
      ].map(([k, v]) => k + '  ' + v).join('\n');
    }

    async function pickPathDir(which) {
      const it = PATH_EDITABLE[which];
      const btn = $('#' + (which === 'img' ? 'path-img-pick'
                          : which === 'data' ? 'path-data-pick' : 'path-temp-pick'));
      if (btn) btn.disabled = true;
      // 对话框会一直挂着直到用户选完 —— 先给一句反馈, 否则弹在别的窗口后面看着像点了没反应
      toast('已打开系统「选择文件夹」窗口，请在弹出的窗口中选择', 'ok');
      try {
        const r = await api('/api/paths/pick', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ which }),
        });
        if (r && r.cancelled) { applyPaths(r); return; }   // 取消: 静默
        if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
        ++wallSeq;
        applyPaths(r);
        toast(it.label + '已设为 ' + ((r.saved || {})[it.key] || '') + '（重启 Vixiq 后生效）', 'ok');
      } catch (e) { toast('选择文件夹失败: ' + (e.message || e), 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    async function clearPathDir(which) {
      const it = PATH_EDITABLE[which];
      const btn = $('#' + it.clear);
      if (btn) btn.disabled = true;
      try {
        const r = await api('/api/paths', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [it.key]: '' }),
        });
        if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
        ++wallSeq;
        applyPaths(r);
        toast(it.label + '已回到默认落点（重启 Vixiq 后生效）', 'ok');
      } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    async function clearWallDir() {
      try {
        const r = await api('/api/wallpaper/dir', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dir: '' }),
        });
        if (!r?.ok) throw new Error(r?.error || '保存失败');
        ++wallSeq;
        const inp = $('#wall-dir-input'), st = $('#wall-dir-state'), clr = $('#wall-dir-clear');
        if (inp) inp.value = '';
        if (clr) clr.hidden = true;
        if (st) st.textContent = r.effective || '（当前没有壁纸，读不到目录）';
        toast('已改回跟随当前壁纸所在文件夹', 'ok');
      } catch (e) { toast('清除失败: ' + (e.message || e), 'err'); }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      for (const [which, it] of Object.entries(PATH_EDITABLE)) {
        $('#path-' + which + '-pick').addEventListener('click', () => pickPathDir(which));
        $('#' + it.clear).addEventListener('click', () => clearPathDir(which));
      }
      $('#wall-dir-pick').addEventListener('click', pickWallDir);
      $('#wall-dir-clear').addEventListener('click', clearWallDir);
    }

    return { bind, loadPaths, readPaths, applyPaths, loadWallDir };
  }

  window.VixiqStoragePaths = { create };
})();
