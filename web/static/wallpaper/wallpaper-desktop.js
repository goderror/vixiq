(function () {
  'use strict';

  function create({
    $, api, apiErr, toast, esc, fmtSize, safeThumb, R18_MASK_SVG,
    getSafemode, isPending, isTabActive, openLightbox, libOnlyThisWork,
  }) {
    // ============ 🖼 当前壁纸 (桌面幻灯片) 信息窗 —— 2026-09-24 ============
    // 桌面幻灯片「现在播的是哪一张」Windows 写在注册表里 (HKCU\Control Panel\Desktop\WallPaper),
    // 后端读得到 → 这里定时问一句: 轮播时看到中意的图, 当场就知道是谁画的、库内对应哪一页、
    // 有没有更高清的一版、这张多余的壁纸要不要删。全程**只读**; 删壁纸必须用户亲手点, 且只进
    // Windows 电脑回收站 (图库和数据库一律不碰)。
    // 刷新讲究: 按「路径+修改时间」比对 —— 同一张不重画(否则 8 秒一次闪烁、点击被打断)。
    let refreshSeq = 0;
    let wallTimer = null, wallKey = '', wallImgUrl = '', wallData = null;

    let pendingReads = 0;
    async function wallRefresh(opts) {
      ++pendingReads;
      try { return await readDesktop(opts); }
      finally { --pendingReads; }
    }

    async function readDesktop(opts) {
      const box = $('#wall-card');
      if (!box) return;
      const deep = !!(opts && opts.deep);
      const seq = ++refreshSeq;
      const modeAt = getSafemode();   // 切换安全模式后, 旧模式发起的回包一律丢弃
      let d = null;
      try { d = await api('/api/wallpaper/current' + (deep ? '?deep=1' : '')); }
      catch (e) {
        if (seq !== refreshSeq || modeAt !== getSafemode()) return;
        // 轮询失败不把整页变成报错页, 但要让用户知道「当前摘要不是最新状态」并可重试
        if (wallKey !== '__error__') {
          wallKey = '__error__';
          box.classList.remove('hidden');
          const name = $('#wall-name'), badges = $('#wall-badges'), body = $('#wall-body');
          if (name) name.textContent = '读取当前桌面壁纸状态失败';
          if (badges) badges.innerHTML = '';
          if (body) body.innerHTML = `<div class="hint err-text">${esc(e.message || e)}</div>`
            + '<button class="btn" type="button" data-wall-action="refresh">重试</button>';
        }
        return;
      }
      if (seq !== refreshSeq || modeAt !== getSafemode()) return;
      if (!d || !d.active) { wallData = null; wallImgUrl = ''; box.classList.add('hidden'); wallKey = ''; return; }
      wallData = d;
      box.classList.remove('hidden');
      const key = d.file.path + '|' + d.file.mtime + '|' + (d.deep ? 1 : 0)
                + '|' + String(d.is_r18)
                + '|' + ((d.usage || {}).used_at || '');
      if (key !== wallKey) { wallKey = key; renderWallCard(d); }
    }

    // 收起 / 展开 (用户嫌它占地方时就收成一行) —— 收起来了就记住, 下次开页面还是收着的
    const WALL_FOLD_KEY = 'vixiq.wall.folded';

    function wallApplyFold(folded) {
      const box = $('#wall-card');
      if (!box) return;
      box.classList.toggle('folded', !!folded);
      const b = $('#wall-fold');
      if (b) {
        b.textContent = folded ? '详情' : '收起';
        b.title = folded ? '查看当前桌面壁纸详情' : '收起当前桌面壁纸详情';
      }
    }

    function wallFold() {
      const box = $('#wall-card');
      if (!box) return;
      const folded = !box.classList.contains('folded');
      try { localStorage.setItem(WALL_FOLD_KEY, folded ? '1' : '0'); } catch (e) {}
      wallApplyFold(folded);
    }


    function wallWatch() {
      // 壁纸管理页开着才轮询, 离开就停 (没人看着的页面不该白跑请求)
      if (wallTimer) { clearInterval(wallTimer); wallTimer = null; }
      wallRefresh();
      wallTimer = setInterval(() => { if (isTabActive('wallpapers') && pendingReads === 0) wallRefresh(); }, 8000);
    }



    // 溯源结论 → 一句话 + 徽章 (用户只关心: 这是谁画的 / 库里有没有 / 是不是重复的一份)
    function wallState(d) {
      const m = d.match || {}, a = d.artwork;
      const relTxt = { same: '库内那张与它一模一样', rotate: '库内那张被转过 90°',
                       crop: '库内那张被裁过', rescale: '库内那张被缩放过' }[m.relation] || '';
      if (!a) {
        if (m.kind === 'weak')
          return { txt: '库内最接近的一张相似度 ' + (m.confidence * 100).toFixed(0) + '%，仅作疑似',
                   badge: '<span class="wall-badge warn">疑似</span>' };
        return { txt: '库内未找到出处（文件名无作品 ID，内容指纹未命中）',
                 badge: '<span class="wall-badge bad">未溯源</span>' };
      }
      const who = '#' + a.artwork_id + ' · ' + (a.author_name || '未知作者');
      const tail = relTxt ? '，' + relTxt : '';
      if (m.kind === 'library')
        return { txt: '壁纸文件就在图库里（' + who + '）',
                 badge: '<span class="wall-badge ok">库内文件</span>' };
      if (m.kind === 'md5')
        return { txt: '库内已有字节完全相同的页（' + who + '）',
                 badge: '<span class="wall-badge ok">内容重复</span>' };
      if (m.kind === 'id')
        return { txt: '按文件名中的作品 ID 定位（' + who + '）' + tail,
                 badge: '<span class="wall-badge ok">按ID溯源</span>' };
      if (m.kind === 'orb')
        return { txt: '按图像特征匹配（' + who + '，相似度 ' + (m.confidence * 100).toFixed(0) + '%）' + tail,
                 badge: '<span class="wall-badge ok">图像溯源</span>' };
      return { txt: who, badge: '' };
    }

    // 作品标题看着像**程序自己拼的**? (路径味 / 就是文件名 / 纯哈希或纯数字)
    // 自定义作品与合并产物入库时标题取的是「来源夹 / 文件名」这类串, 一眼就是没做完 —— 这种不算真标题
    function machineTitle(t, fname) {
      t = String(t || '').trim();
      if (!t) return true;
      if (/[/\\#]/.test(t)) return true;
      const stem = String(fname || '').replace(/\.[^.]+$/, '');
      if (stem && t === stem) return true;
      const head = t.split('_p')[0];
      return /^\d+$/.test(head) || (/^[0-9a-fA-F]{8,}$/.test(head));
    }

    // 壁纸卡标题: 真标题优先; 程序拼出来的标题不算真标题, 让 AI 那句顶上来
    function wallTitle(a, d) {
      const f = (d && d.file) || {}, ai = (d && d.ai) || {};
      const t = a ? String(a.title || '').trim() : '';
      if (t && !machineTitle(t, f.name)) return t;
      if (String(ai.state || '') === 'ready' && String(ai.title || '').trim())
        return String(ai.title).trim();
      return a ? '（无标题）' : '未溯源';
    }

    // 壁纸来源标签：一张原图可以派生多个壁纸（裁剪/缩放/放大版），这里说明当前这张是怎么来的
    const WALL_USAGE_SRC = { library: '图库原图', crop: '裁剪版', wall: '壁纸夹' };

    // 当前壁纸 ↔ 溯源到的那张原图：显示原图尺寸 + 两者的形态关系
    function wallSourceText(d) {
      const src = d.source_page, f = d.file || {}, m = d.match || {};
      if (!src || !src.width || !src.height) return '';
      const area = (f.width || 0) * (f.height || 0), sarea = src.width * src.height;
      const verdict = (m.relation === 'same' || (f.width === src.width && f.height === src.height))
        ? '与原图尺寸一致'
        : m.relation === 'crop' ? '原图的裁剪版'
        : m.relation === 'rescale' ? (area > sarea ? '原图的放大版' : '原图的缩小版')
        : m.relation === 'rotate' ? '原图旋转 90°'
        : area > sarea ? '比原图更大' : area < sarea ? '比原图小' : '与原图尺寸一致';
      return '原图 ' + src.width + '×' + src.height
        + (src.page_num == null ? '' : '（第 ' + (Number(src.page_num) + 1) + ' 页）')
        + ' · ' + verdict;
    }

    function wallActions(a, f, m) {
      const groups = [];
      groups.push(['切换',
        '<button class="btn" data-wall-action="prev">⏮️ 上一张</button>'
        + '<button class="btn" data-wall-action="next">⏭️ 下一张</button>'
        + '<button class="btn ghost" data-wall-action="shuffle"'
        + ' title="从壁纸夹随机换一张">🔀 随机</button>']);
      const view = [];
      if (a && a.author_id) {
        view.push(`<button class="btn" data-aw-action="openAuthorDetail" data-id="${esc(a.author_id)}">👤 作者</button>`);
      }
      if (a) {
        view.push('<button class="btn" data-wall-action="work" data-id="' + esc(a.artwork_id) + '">📚 在库中查看</button>');
        view.push('<button class="btn" data-wall-action="copy" data-id="' + esc(a.artwork_id) + '">🔗 复制链接</button>');
      }
      if (view.length) groups.push(['查看', view.join('')]);
      const tools = ['<button class="btn ghost" data-wall-action="open-folder">📂 打开文件夹</button>'];
      if (m.kind === 'none' || m.kind === 'weak') {
        tools.push('<button class="btn ghost" data-wall-action="deep"'
          + ' title="用 ORB 图像特征在库里找最像的一张（首次要加载整库特征，可能较慢）">🔍 图像溯源</button>');
      }
      groups.push(['工具', tools.join('')]);
      if (f.in_library) {
        groups.push(['移除', '<span class="muted">这张就是图库里的原图，只能查看；删除请走图库。</span>']);
      } else if (f.in_wall_dir === 0) {
        const reason = f.wall_dir_state === 'unset' ? '还没设置壁纸夹，只能查看。'
          : f.wall_dir_state === 'invalid' ? '配置的壁纸夹不可用，只能查看。'
          : '当前壁纸在壁纸夹外，只能查看。';
        groups.push(['移除', '<span class="muted">' + reason + '</span>']);
      } else {
        groups.push(['移除', '<button class="btn danger" data-wall-action="recycle">送入 Windows 回收站…</button>']);
      }
      return '<div class="wall-actions">' + groups.map(([label, html]) =>
        '<div class="wall-act-row"><span class="wall-act-label">' + esc(label) + '</span>'
        + html + '</div>').join('') + '</div>';
    }

    function wallGuardRating(d) {
      // 当前桌面/预览统一走这里的 fail-safe: 只有接口明确普通(0)才放行,
      // 未知、冲突、旧接口缺字段一律按受限处理 (安全模式关闭时仍正常显示)。
      const direct = d && d.is_r18;
      if (direct === 0 || direct === 1) return direct;
      const a = d && d.artwork;
      return (a && a.is_r18 === 0) ? 0 : 1;
    }

    function renderWallCard(d) {
      const f = d.file, m = d.match || {}, a = d.artwork, st = wallState(d);
      const r18 = wallGuardRating(d);
      const dim = (f.width && f.height) ? (f.width + '×' + f.height) : '尺寸未知';
      // root=img 只认相对图库根的路径, root=wall 才是夹内文件名
      // wp=1: 壁纸发图入口, 安全模式按实际字节核验 (含当前桌面直接用图库原图)
      wallImgUrl = '/api/local-img?p=' + encodeURIComponent(f.in_library && f.rel ? f.rel : f.name)
                 + '&root=' + (f.in_library ? 'img' : 'wall') + '&wp=1';
      const srcTxt = wallSourceText(d);
      const pos = (d.folder && d.folder.index > 0 && d.folder.total)
        ? '壁纸夹第 ' + d.folder.index + ' / ' + d.folder.total + ' 张' : '';
      const u = d.usage || null;
      const usageHtml = u
        ? '<span class="wf-tag">' + esc(WALL_USAGE_SRC[u.source] || u.source || '未知') + '</span>'
          + ' <span class="muted">设置于 ' + esc(String(u.used_at || '').replace('T', ' ').slice(0, 19)) + '</span>'
        : '<span class="muted">来源未记录</span>';
      $('#wall-name').textContent = a && a.title ? a.title : f.name;
      $('#wall-name').title = f.name;
      // 上一张/下一张实际候选目录以后端 switch 为准: 配置壁纸夹优先, 未配置回退当前文件目录。
      const sw = d.switch || {};
      const switchDir = String(sw.dir || '');
      const switchName = switchDir.split(/[\\/]/).filter(Boolean).pop() || '';
      const switchSource = sw.source || (switchDir ? 'current' : 'none');
      const rangeLabel = switchSource === 'configured' ? `壁纸夹「${switchName}」`
        : switchSource === 'current' ? `当前壁纸所在文件夹「${switchName}」`
        : '可切换的壁纸夹';
      // 可切换性以后端与实际步进同源的 can_step 为准: 空夹/只剩当前一张时禁用并说明原因
      const switchCan = sw.can_step === undefined ? switchSource !== 'none' : !!sw.can_step;
      const noSwitchText = sw.reason === 'empty' ? '壁纸夹里没有可换的图片'
        : sw.reason === 'only_current' ? '壁纸夹里只剩当前这一张'
        : sw.reason === 'single_other' ? '壁纸夹里只有另一张图片，当前壁纸不在其中'
        : '没有可切换的壁纸夹';
      const prevBtn = $('#wall-prev'), nextBtn = $('#wall-next');
      if (prevBtn) {
        prevBtn.title = switchCan ? `在${rangeLabel}中切换到上一张` : noSwitchText;
        prevBtn.disabled = !switchCan;
      }
      if (nextBtn) {
        nextBtn.title = switchCan ? `在${rangeLabel}中切换到下一张` : noSwitchText;
        nextBtn.disabled = !switchCan;
      }
      $('#wall-badges').innerHTML = st.badge;
      $('#wall-pos').textContent = pos;
      $('#wall-body').innerHTML =
        '<img class="wall-thumb" src="' + safeThumb(f.thumb, { is_r18: r18 }) + '" alt=""'
          + ' title="点开看大图（可左右看库内其它页）" data-wall-action="preview">'
        + '<div class="wall-info">'
        +   '<div class="wall-line"><b>' + esc(wallTitle(a, d)) + '</b>'
        +     (a ? ' <span class="muted">#' + esc(a.artwork_id) + ' · ' + esc(a.author_name || '') + '</span>' : '')
        +   '</div>'
        +   '<div class="wall-line muted">' + esc(dim + ' · ' + fmtSize(f.size)) + '</div>'
        +   (srcTxt ? '<div class="wall-line">' + esc(srcTxt) + '</div>' : '')
        +   '<div class="wall-line muted">' + esc(st.txt) + '</div>'
        +   '<div class="wall-line">' + usageHtml + '</div>'
        +   '<div class="wall-line muted wall-path" title="' + esc(f.dir) + '">' + esc(f.dir) + '</div>'
        +   (d.deep_error ? '<div class="wall-line err-text">图像溯源失败：' + esc(d.deep_error) + '</div>' : '')
        +   wallActions(a, f, m)
        + '</div>';
    }

    // 点缩略图看大图: 复用图库的 Lightbox (库内页一起给它, 就能左右翻页对比清晰度)
    function wallPreview() {
      const d = wallData || null, f = d && d.file;
      if (!wallImgUrl || !f) return;
      const a = d.artwork;
      // 刚开启安全模式、新分级未回来: 预览也只给占位, 不沿用关闭态的真实地址
      const pendingMask = getSafemode() && isPending();
      const r18 = pendingMask ? 1 : wallGuardRating(d);
      const wp = { page_num: 0, url: pendingMask ? R18_MASK_SVG : wallImgUrl,
                   is_r18: r18, width: f.width, height: f.height,
                   title: (a ? a.title : '') || f.name, author_name: a ? a.author_name : '',
                   artwork_id: a ? a.artwork_id : '' };
      const pages = [wp].concat((a && d.pages) ? d.pages.map(p => Object.assign({}, p, { is_r18: r18 })) : []);
      openLightbox(wp, pages, null);
    }

    async function wallAct(what) {
      if (what === 'open-folder') {
        const r = await api('/api/wallpaper/open-folder', { method: 'POST' });
        if (apiErr(r)) toast(apiErr(r), 'err');
        return;
      }
      if (what === 'next' || what === 'prev' || what === 'shuffle') {
        // 只是「在壁纸夹里换一张」看看, 幻灯片的间隔/乱序/目录都不动
        const url = what === 'prev' ? '/api/wallpaper/prev'
          : what === 'shuffle' ? '/api/wallpaper/next?shuffle=1'
          : '/api/wallpaper/next';
        const r = await api(url, { method: 'POST' });
        const e = apiErr(r);
        if (e) { toast(e, 'err'); return; }
        const verb = what === 'prev' ? '已切到上一张：'
          : what === 'shuffle' ? '已随机换到：' : '已切到下一张：';
        // 与后端返回的实际候选目录同源, 避免提示按当前文件目录而实际在配置壁纸夹里挑图
        const switchName = String(r.switch_dir || '').split(/[\\/]/).filter(Boolean).pop() || '';
        const where = r.switch_dir_source === 'configured' ? `（壁纸夹「${switchName}」）`
          : r.switch_dir_source === 'current' ? `（当前文件夹「${switchName}」）` : '';
        toast(verb + (r.name || '') + where, 'ok');
        wallKey = ''; wallRefresh();
        return;
      }
      if (what === 'recycle') {
        const f = wallData && wallData.file;
        if (!f) return;
        // 先让服务端按当前显示对象签发确认身份: 卡片若已换对象/内容, 这里直接 409,
        // 不会拿旧卡片去确认另一个文件 (目录、路径、文件 ID、内容 MD5 一起绑定)。
        const prep = await api('/api/wallpaper/recycle/prepare', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: f.path, file_id: f.file_id,
                                 mtime_ns: f.mtime_ns, size: f.size }) });
        const prepErr = apiErr(prep);
        if (prepErr) {
          toast(prepErr, 'err');
          wallKey = ''; wallRefresh();
          return;
        }
        const id = (prep && prep.identity) || null;
        if (!id) { toast('服务端未返回确认身份，请重试', 'err'); return; }
        const where = id.wall_dir ? `壁纸夹「${id.wall_dir}」` : '壁纸夹';
        if (!confirm('送入 Windows 电脑回收站？\n\n'
          + `· 文件：${id.name}\n`
          + `· 会先把桌面切到${where}里的另一张，切换成功后再回收这个文件\n`
          + '· 只删壁纸夹里的这一个文件，图库和数据库都不动\n'
          + '· 回收站里随时可以还原')) return;
        const r = await api('/api/wallpaper/recycle', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(id) });
        const e = apiErr(r);
        if (e) {
          toast(e, 'err');
          wallKey = ''; wallRefresh();
          return;
        }
        const nextName = r.next ? String(r.next).split(/[\\/]/).pop() : '';
        const indexWarning = String(r?.index_warning ?? '').trim();
        toast('已将「' + id.name + '」送入 Windows 回收站'
          + (nextName ? '；桌面已切换到「' + nextName + '」' : '')
          + (indexWarning ? '；' + indexWarning : ''), indexWarning ? 'err' : 'ok');
        wallKey = ''; wallRefresh();
      }
    }
    // 复制当前壁纸对应作品的 pixiv 链接 (小控件那颗「复制作品链接」同口径)
    async function wallCopyLink(aid) {
      const url = 'https://www.pixiv.net/artworks/' + aid;
      try {
        await navigator.clipboard.writeText(url);
        toast('已复制：' + url, 'ok');
      } catch (e) {
        window.prompt('复制失败，请手动复制：', url);
      }
    }

    function invalidate() {
      ++refreshSeq;
      wallKey = '';
    }


    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      try {
        // 默认收成一行摘要; 用户手动展开过才按记忆的偏好来
        const savedFold = localStorage.getItem(WALL_FOLD_KEY);
        wallApplyFold(savedFold === null ? true : savedFold === '1');
      } catch (e) {}
      $('#wall-prev').addEventListener('click', () => wallAct('prev'));
      $('#wall-next').addEventListener('click', () => wallAct('next'));
      $('#wall-refresh').addEventListener('click', () => wallRefresh());
      $('#wall-fold').addEventListener('click', wallFold);
      $('#wall-card').addEventListener('click', event => {
        const el = event.target.closest?.('[data-wall-action]');
        if (!el) return;
        const { wallAction: action, id } = el.dataset;
        switch (action) {
          case 'preview': return wallPreview();
          case 'refresh': return wallRefresh();
          case 'deep': return wallRefresh({ deep: true });
          case 'work': return libOnlyThisWork(id);
          case 'copy': return wallCopyLink(id);
          default: return wallAct(action);
        }
      });
    }

    return { bind, wallWatch, wallRefresh, invalidate, hasData: () => !!wallData };
  }

  window.VixiqWallpaperDesktop = { create };
})();
