(function () {
  'use strict';

  function create({
    $, api, apiErr, toast, esc, esq, libSync, chkRun, openLibModal, closeLibModal,
    opProgressHtml, opClaimModal, opProgressPaint, opModalSeq, opModalSame, claimSectionHtml,
    loadLibrary, loadLibFacets, loadStats, opPollJobStatus, opTrackJob, opModalMatches,
  }) {
    let _tidyPlans = [];
    // ============ 一键整理 (预览后执行) ============
    // 顶部「❔ 说明」: 展开/收起各项操作的说明面板 (默认收起, 只在需要时看)
    function tidyHelpToggle(btn) {
      const box = document.getElementById('tidy-help');
      if (!box) return;
      const opened = box.classList.toggle('hidden') === false;
      if (btn) btn.textContent = opened ? '❔ 收起' : '❔ 说明';
    }

    // ============ 一键整理 (预览后执行) ============
    let _tidyRun = null;        // 当前/最近一次整理任务 {id,state,...}; 重开入口接回
    let _tidyStart = null;      // 启动请求等待器 {seq}: 重开入口绑定同一次启动等待

    async function openTidyPreview() {
      // 重新进入入口: 等待任务号 / 运行中 / 已结束 分别接回
      if (_tidyRun) {
        if (_tidyRun.state === 'running') {
          if (_tidyRun.id) tidyResumeRun(_tidyRun.id);
          else tidyResumeStarting();      // 启动尚未返回任务号, 不查 undefined
          return;
        }
        tidyShowResult(_tidyRun);
        return;
      }
      // 先立即可见: 扫描目录与检查冲突可能耗时, 不能等接口回来才开弹窗
      openLibModal('🧹 整理文件夹',
        opProgressHtml('tidy-preview-progress', {
          mode: 'flow', text: '正在扫描目录与检查冲突…' }) +
        `<div class="hint">预览只生成计划，不移动任何文件。</div>
         <div class="modal-actions"><button class="btn ghost" data-tidy-action="closeLibModal">取消</button></div>`,
        { lg: true });
      opClaimModal('tidy-preview');
      opProgressPaint('tidy-preview-progress', {
        mode: 'flow', stage: '正在扫描目录与检查冲突' });
      const seq = opModalSeq();
      try {
        // 「🪄 认领散落 pixiv 页」并入一键整理 (去掉独立按钮):
        // 离线认领扫描与整理预览并行, 弹窗里认领分区在上、文件归位表格在下, 各自独立执行。
        const [r, scan] = await Promise.all([
          api('/api/library/tidy/preview', { method: 'POST' }),
          api('/api/library/claim-scan', { method: 'POST' }).catch(() => null),
        ]);
        if (!opModalSame(seq)) return;   // 迟到预览: 用户已离开本次预览弹窗
        if (apiErr(r)) throw new Error(apiErr(r));
        const counts = r.counts || {};
        const hasPlans = Array.isArray(r.plans);
        if (!hasPlans && counts.total !== 0) throw new Error('服务端没有返回整理计划');
        const claimHtml = claimSectionHtml(scan);
        if (counts.total === 0) {
          openLibModal('🧹 整理文件夹',
            (claimHtml || '<div class="hint">图库摆放已经全部规范：没有需要规范、认领或待确认的内容 ✓</div>') +
            '<div class="modal-actions"><button class="btn ghost" data-tidy-action="closeLibModal">关闭</button></div>',
            { lg: true });
          opClaimModal('tidy-preview');
          return;
        }
        // 类型徽标 (emoji 一律补 U+FE0F 变体选择符 —— 🏷/❓ 缺了会渲染成黑白方框; 鼠标悬停出说明)
        const TYPE_BADGE = { rename: '🏷️ 目录规范', move: '📦 位置规范', filrename: '📝 命名规范', rmdir: '🧹 清理空夹', categorize: '❓️ 待确认' };
        const TYPE_TIP = {
          rename: '把作者文件夹名规范成「作者名_作品ID」。名字取自数据库（现用名 + 作者ID），不猜文件夹名；只改文件夹名，里面的文件不动。',
          move: '把散落在根目录或错误位置的图片，搬进它该在的作者文件夹：顶层是「作者名_作者ID」，里面按来源分「站点@账号」子夹（单来源也一样建这层，否则夹名里看不出作品来自哪个站）。目标路径同样由数据库算出。移动后同步数据库路径。',
          filrename: '把没有信息量的乱码文件名（纯哈希串 / 纯数字 / 太短）改成可读名字：pixiv 作品用作品ID，其他来源用「站点@账号_序号」。名字本身可读的一律不动。',
          rmdir: '只删真正空的文件夹。归位/平铺会把图从一个夹搬到另一个夹，原目录本轮搬空后在同一次整理里收尾；夹里只要有任意文件（含 PSD/TXT、隐藏文件、Thumbs.db、失败残留）就保留，绝不递归强删。',
          categorize: '磁盘与数据库对不上，或身份无法识别 —— 系统不做猜测，留待人工判定；默认不勾选，执行时不会改动任何数据。'
        };
        _tidyPlans = r.plans || [];
        const rows = (r.plans || []).map(p => {
          // 「待确认 · 作者归属存疑」: 给逐条出入口 —— 采纳夹名(写库) / 保持数据库(什么都不动)
          const claimBtns = (p.claim_aid && p.artwork_id) ? `
            <div class="tidy-claim">
              <button type="button" class="btn mini accent"
                data-tidy-action="tidyAdoptClaim" data-id="${esc(p.artwork_id)}" data-aid="${esc(p.claim_aid)}" data-name="${esc(p.claim_name)}"
                title="把「${esc(p.claim_name)}」(${esc(p.claim_aid)}) 写入数据库作为该作品的作者">✔ 采用夹名</button>
              <button type="button" class="btn mini"
                data-tidy-action="keepRecord"
                title="不做任何写入；执行「目录规范」后文件夹名会改成数据库里的作者名">✋ 保持数据库</button>
            </div>` : '';
          return `
          <tr class="${p.auto ? '' : 'tidy-risk'}">
            <td class="tidy-chk-cell">
              <input type="checkbox" class="tidy-chk" data-id="${p.id}" ${p.auto ? 'checked' : 'disabled'} title="${p.auto ? '勾选后执行此项' : '无法自动执行，需人工确认'}">
            </td>
            <td title="${esc(TYPE_TIP[p.type] || '')}">${TYPE_BADGE[p.type] || p.type}</td>
            <td class="tidy-from" title="${esc(p.from)}">
              <span class="tidy-path-text">${esc(p.from || '（根目录）')}</span>
              <button type="button" class="tidy-open" data-tidy-action="openTidyLoc" data-value="${p.id}" title="打开所在位置确认">📂</button>
            </td>
            <td>→</td>
            <td class="tidy-to" title="${esc(p.to)}">${esc(p.to)}</td>
            <td class="hint">${esc(p.reason)}${p.files.length ? ` · <b>${p.files.length}</b> 个文件` : ''}${claimBtns}</td>
          </tr>`;
        }).join('');
        const riskNote = counts.need_confirm
          ? `<div class="hint err-text">⚠ 其中 ${counts.need_confirm} 项需人工判定（默认不勾选，执行时不会改动任何数据）：可能是作者归属存疑，也可能是身份无法识别。核对「说明」列后可重新整理。</div>` : '';
        // 顶部只留一行计数摘要, 详细说明收进「❔ 说明」折叠面板 (鼠标悬停表格里的类型徽标也会出对应提示)
        const helpHtml =
          `<div id="tidy-help" class="tidy-help hidden">
            <div class="doc-title">数据怎么流动（唯一标准）</div>
            <div class="doc-note" style="margin-top:4px">
              <b>用户 → 数据库 → 磁盘</b>，只有这一个方向。数据库是唯一真相，文件夹名和文件名都是<b>产物</b>。
              系统<b>不会</b>根据文件夹名去改数据库；两边对不上时只把它列进「待确认」，人工定案后才写库，再由数据库同步到磁盘。
            </div>
            <div class="doc-title" style="margin-top:10px">本次包含的操作</div>
            <ul>
              <li><b>🏷️ 目录规范</b> · ${esc(TYPE_TIP.rename)}</li>
              <li><b>📦 位置规范</b> · ${esc(TYPE_TIP.move)}<ul>
                <li>顶层 = <code>作者名_作者ID</code>，里面 = <code>站点@账号</code>（无账号用 <code>#站点#</code>，未知来源 <code>#其他来源#</code>）。</li>
                <li><b>单来源也建这层来源子夹</b>：以前单来源会平铺进作者夹，结果夹名里看不出作品来自哪个站（如 <code>bilibili@Colorful辉色</code> 被搬成 <code>Colorful辉色_local_xxx</code>）；现在统一保留来源这一层。没有作者的作品才平铺 <code>站点@账号</code>。</li>
              </ul></li>
              <li><b>📝 命名规范</b> · ${esc(TYPE_TIP.filrename)}<ul>
                <li>pixiv 作品 → <code>{作品ID}_p{页码}.ext</code>（与下载一致）；已带规范名字的 pixiv 文件一律不动。</li>
                <li>非 pixiv 且原名是<b>纯哈希串、纯顺序号、太短</b>这类无信息乱码 → <code>{站点@账号}_{序号}.ext</code>，序号按作品 ID 排序生成、可重现。</li>
                <li><b>不写作者名</b>：作者名归数据库管，写进文件名就会被「可读名一律不动」永久固化，以后作者改名再也纠不回来。</li>
                <li><b>放大版（waifu2x / w2x）算特殊格式</b>：放大标记是「这是放大版」的唯一线索，一律保留，只把写法拉齐成 <code>_waifu2x[_noiseN][_scaleNx]</code>（固定顺序、<code>scale2x1</code>→<code>scale2x</code>、缩写 <code>w2x2x</code>→<code>waifu2x_scale2x</code>）。</li>
                <li>名字本身可读的（含中文/日文/英文单词/人名）<b>一律保留不动</b>；同一文件夹内撞名才加「 (2)」。</li>
              </ul></li>
              <li><b>🧹 清理空夹</b> · ${esc(TYPE_TIP.rmdir)}<ul>
                <li>为什么整理要管这个：<b>归位/平铺会把图从一个夹搬到另一个夹，从而留下空夹</b>；本轮搬空的源目录在同一次「整理」里收尾，不用再跑去健康面板点一遍「删除空文件夹」。</li>
                <li>只列最外面那一处；执行时由深到浅逐级删除，不递归强删。目录里只要有任意文件（PSD/TXT、隐藏文件、Thumbs.db、失败残留）就保留。</li>
              </ul></li>
              <li><b>❓️ 待确认</b> · ${esc(TYPE_TIP.categorize)}<ul>
                <li><b>作者归属存疑</b>：文件夹名解析出的作者与数据库记录不一致（例如夹名说「kase_22」(43460823)，库里记的是「ユウマロ」(22)）。以哪边为准需人工指定，定案后不再提示。</li>
                <li>该文件夹会被<b>暂时冻结</b>，不参与目录/位置/命名规范，免得先按库里改了磁盘、证据就没了。</li>
              </ul></li>
            </ul>
            <div class="doc-note">底下表格逐条列出「当前 → 目标」与理由，请核对后再执行。点行内 <b>📂</b> 可在资源管理器中打开所在位置核对。</div>
          </div>`;
        openLibModal(`🧹 整理文件夹 · 预览 ${counts.total} 项`,
          `<div class="hint tidy-sum"><button type="button" class="help-toggle" data-tidy-action="tidyHelpToggle" title="展开 / 收起各项操作的说明">❔ 说明</button>` +
            `目录规范 <b>${counts.rename}</b> · 位置规范 <b>${counts.move}</b> · 命名规范 <b>${counts.filrename || 0}</b> · 清理空夹 <b>${counts.rmdir || 0}</b>` +
            (counts.rmdir_pending ? `（预计搬空 <b>${counts.rmdir_pending}</b>）` : '') +
            ` · 待确认 <b>${counts.categorize}</b>` +
            (counts.conflict ? ` · <span class="err-text">冲突 <b>${counts.conflict}</b></span>` : '') +
            `　可自动执行 <b>${counts.auto}</b> 项 / 共涉及 <b>${counts.files}</b> 个文件</div>` +
          claimHtml +
          helpHtml +
          riskNote +
          '<div class="tidy-table-wrap"><table class="table"><thead><tr><th class="tidy-chk-cell"><input type="checkbox" id="tidy-selall" checked title="全选/取消所有可执行项"></th><th>类型</th><th>当前</th><th></th><th>目标</th><th>说明</th></tr></thead>' +
          `<tbody>${rows}</tbody></table></div>` +
          `<div class="modal-actions">
            <label class="tidy-selall-label"><input type="checkbox" id="tidy-selall-bottom" checked> ☑ 全选可执行项</label>
            <button class="btn accent" data-tidy-action="applyTidySel">✅ 执行整理 (<span id="tidy-sel-n">${counts.auto}</span> 项)</button>
            <button class="btn ghost" data-tidy-action="closeLibModal">取消</button>
          </div>`, { lg: true });
        opClaimModal('tidy-preview');
        // 全选联动 (顶部表头 + 底部按钮旁两个开关)
        const syncSel = () => {
          const all = Array.from(document.querySelectorAll('.tidy-chk')).filter(cb => !cb.disabled);
          const on = all.filter(cb => cb.checked).length;
          const state = on === all.length && all.length > 0;
          const s1 = $('#tidy-selall'), s2 = $('#tidy-selall-bottom');
          if (s1) s1.checked = state;
          if (s2) s2.checked = state;
          const n = $('#tidy-sel-n');
          if (n) n.textContent = on;
        };
        const bindSelAll = (id) => {
          const el = $(id);
          if (!el) return;
          el.addEventListener('change', () => {
            document.querySelectorAll('.tidy-chk').forEach(cb => { if (!cb.disabled) cb.checked = el.checked; });
            syncSel();
          });
        };
        bindSelAll('#tidy-selall'); bindSelAll('#tidy-selall-bottom');
        document.querySelectorAll('.tidy-chk').forEach(cb =>
          cb.addEventListener('change', syncSel));
      } catch (e) {
        if (!opModalSame(seq)) return;   // 迟到预览失败不碰当前弹窗
        openLibModal('🧹 整理文件夹', `<div class="hint err-text">预览失败: ${esc(e.message)}</div>` +
          '<div class="modal-actions"><button class="btn ghost" data-tidy-action="closeLibModal">关闭</button></div>');
        opClaimModal('tidy-preview');
      }
    }

    // 打开整理项所在位置 (from 文件夹, 根目录散件定位到具体文件)
    async function openTidyLoc(id) {
      const p = (_tidyPlans || []).find(x => String(x.id) === String(id));
      if (!p) return;
      let rel = p.from || (p.files && p.files[0]);
      if (!rel) { toast('该行没有本地路径可打开', 'err'); return; }
      try {
        await api('/api/library/open-folder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: rel })
        });
        toast('已在资源管理器中打开 📂', 'ok');
      } catch (e) { toast('打开失败: ' + e.message, 'err'); }
    }

    // 「待确认 · 作者归属存疑」→ 采纳文件夹名(写库)。这是单向闭环里唯一的回流写入动作:
    // 用户判断 → 写数据库 → 下次整理由数据库去改磁盘。作者已建档时只改作品归属, 不动库里的作者名。
    async function tidyAdoptClaim(artworkId, aid, name) {
      if (!confirm(`确认作品 ${artworkId} 的作者是「${name}」(${aid})？\n\n` +
        `这会写入数据库；之后文件夹名与文件名都会按数据库来规范。`)) return;
      try {
        const r = await api('/api/library/tidy/adopt-claim', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: artworkId, author_id: aid, author_name: name })
        });
        if (apiErr(r)) throw new Error(apiErr(r));
        toast(`作品 ${artworkId} 已归入作者「${r.name}」✓ 重新整理后这条不会再出现`, 'ok');
        loadLibrary(); loadLibFacets(); loadStats();
        await openTidyPreview();
      } catch (e) { toast('写入失败: ' + e.message, 'err'); }
    }

    function applyTidySel() {
      const ids = Array.from(document.querySelectorAll('.tidy-chk:checked'))
        .map(cb => Number(cb.dataset.id));
      if (!ids.length) { toast('未勾选任何整理项', 'warn'); return; }
      applyTidy(ids);
    }

    function tidyPollJob(jobId, onState) {
      // 共用轮询: 整理只提供任务地址与错误文案
      return opPollJobStatus('/api/library/tidy/apply/job', jobId, onState,
                             { errorText: '整理失败', timeoutText: '整理超时' });
    }

    function tidyRunProgressHtml() {
      return opProgressHtml('tidy-run-exec', {
          mode: 'count', label: '执行整理', text: '正在核对整理计划…' }) +
        opProgressHtml('tidy-run-rmdir', {
          mode: 'count', label: '清理空目录', text: '正在确定目录候选…', hidden: true }) +
        `<div class="op-note" id="tidy-run-note">正在核对预览中的计划…</div>
         <div class="modal-actions"><button class="btn ghost" disabled>执行中…</button></div>`;
    }

    function tidyPaintRun(job) {
      const planned = !!job.planned || job.state === 'done';
      const total = Number(job.total || 0);
      const execDone = job.state === 'done'
        ? total : Math.min(Number(job.done || 0), total || Number(job.done || 0));
      opProgressPaint('tidy-run-exec', {
        mode: 'count',
        done: planned ? execDone : 0,
        total: planned ? total : 0,
        label: '执行整理',
        stage: planned ? '执行整理' : '正在核对整理计划',
        text: planned && total > 0 ? `已处理 ${execDone}／${total} 项`
          : planned ? (job.state === 'done' ? '无整理项需要执行' : '没有需要移动或改名的项目')
          : '正在核对整理计划…',
      });
      const rtotal = Number(job.rmdir_total || 0);
      if (rtotal > 0) {
        const rdone = job.state === 'done'
          ? rtotal : Math.min(Number(job.rmdir_done || 0), rtotal);
        opProgressPaint('tidy-run-rmdir', {
          mode: 'count', hidden: false, done: rdone, total: rtotal,
          label: '清理空目录', stage: '清理空目录',
          text: `已处理 ${rdone}／${rtotal} 个目录`,
        });
      } else {
        opProgressPaint('tidy-run-rmdir', { mode: 'count', hidden: true });
      }
      const note = $('#tidy-run-note');
      if (note) {
        note.textContent = job.pollError
          ? `查询中断：${job.pollError}（保留最后进度，可继续查询）`
          : job.state === 'error' ? (job.error || '执行失败')
          : !planned ? '正在核对预览中的计划…'
          : job.stage === '清理空目录' ? '整理计划已处理完，正在清理本轮搬空的目录…'
          : total === 0 ? '没有需要移动或改名的项目，正在收尾…'
          : '正在执行预览中勾选的整理计划…';
      }
    }

    function tidyRunWatch(jobId) {
      const owner = 'tidy:' + jobId;
      return opTrackJob('tidy', jobId, {
        url: '/api/library/tidy/apply/job',
        errorText: '整理失败',
        timeoutText: '整理超时',
        onState: j => {
          if (!_tidyRun || _tidyRun.id !== jobId) return;
          _tidyRun = { ...j };
          if (opModalMatches(owner)) tidyPaintRun(_tidyRun);
        },
        onDone: async job => {
          if (!_tidyRun || _tidyRun.id !== jobId) return;
          _tidyRun = { ...job, state: job.state || 'done' };
          if (opModalMatches(owner)) tidyPaintRun(_tidyRun);
          await new Promise(r => setTimeout(r, 350));
          // 延时后再次确认归属: 用户可能已切到别的弹窗
          if (opModalMatches(owner)) {
            closeLibModal();
            tidyShowResult(_tidyRun);
          } else {
            _tidyRun._refreshed = true;
            loadLibrary(); libSync(); loadStats();
          }
        },
        onError: e => {
          if (!_tidyRun || _tidyRun.id !== jobId) return;
          if (e.job) {
            // 任务本身失败: 状态先保存, 只在归属匹配时展示
            _tidyRun = { ...e.job, state: 'error' };
            if (opModalMatches(owner)) {
              tidyPaintRun(_tidyRun);
              tidyShowResult(_tidyRun);
            } else {
              _tidyRun._refreshed = true;
            }
            return;
          }
          // 查询中断: 状态先保存, 只在归属匹配时提示继续查询
          _tidyRun = { ..._tidyRun, pollError: e.message };
          if (opModalMatches(owner)) {
            tidyPaintRun(_tidyRun);
            tidyShowPollError(jobId, e);
          }
        },
      });
    }

    function tidyShowPollError(jobId, e) {
      // 只在当前弹窗属于这个任务时调用 (tidyRunWatch 已核对归属)
      const msg = `查询中断：${esc(e.message)}（已保留最后进度，可继续查询）`;
      const note = $('#tidy-run-note');
      if (note) note.textContent = msg;
      const actions = document.querySelector('#lib-modal .modal-actions');
      if (actions) actions.innerHTML =
        `<button class="btn accent" data-tidy-action="tidyResumeRun" data-value="${jobId}">🔄 继续查询</button>` +
        '<button class="btn ghost" data-tidy-action="closeLibModal">关闭</button>';
    }

    function tidyResumeStarting() {
      // 启动请求还在等待任务号: 接回同一次等待, 不发起 undefined 查询
      openLibModal('🧹 整理文件夹 · 执行中', tidyRunProgressHtml(), { lg: true });
      opClaimModal('tidy-starting');
      if (_tidyStart) _tidyStart.seq = opModalSeq();
      tidyPaintRun(_tidyRun);
    }

    function tidyResumeRun(jobId) {
      if (!_tidyRun || _tidyRun.id !== jobId) {
        _tidyRun = { id: jobId, state: 'running', planned: false };
      }
      if (_tidyRun.pollError) _tidyRun = { ..._tidyRun, pollError: '' };
      openLibModal('🧹 整理文件夹 · 执行中', tidyRunProgressHtml(), { lg: true });
      opClaimModal('tidy:' + jobId);
      tidyPaintRun(_tidyRun);
      if (_tidyRun.state === 'running') tidyRunWatch(jobId);
      else tidyShowResult(_tidyRun);
    }

    function tidyShowResult(job) {
      const r = job.result || {};
      if (job.state === 'error') {
        openLibModal('⚠ 整理失败',
          `<div class="hint err-text">${esc(job.error || '执行失败')}</div>` +
          '<div class="modal-actions">' +
          '<button class="btn accent" data-tidy-action="tidyResetAndPreview">🔄 重新预览</button>' +
          '<button class="btn ghost" data-tidy-action="closeLibModal">关闭</button></div>',
          { lg: true });
        opClaimModal('tidy-result:' + (job.id || ''));
        return;
      }
      if (!job._refreshed) {
        job._refreshed = true;
        loadLibrary(); libSync(); loadStats();
      }
      const fail = (r.failed || []).length;
      const stale = (r.stale || []).length;
      const dbf = (r.db_failed || []).length;
      const partial = !!(fail || stale || dbf);
      const failRows = (r.failed || []).map(x => `<li>${esc(x)}</li>`).join('');
      const staleRows = (r.stale || []).map(x => `<li>${esc(x)}</li>`).join('');
      const dbfRows = (r.db_failed || []).map(x =>
        `<li><code>${esc(x.old)}</code> → <code>${esc(x.new)}</code>` +
        `<span class="hint">（${esc(x.stage)}${x.error ? ': ' + esc(x.error) : ''}）</span></li>`).join('');
      const title = partial ? '⚠ 整理完成，部分项目需要处理' : '✅ 整理完成';
      const html =
        `<div class="hint">目录规范 <b>${r.renamed || 0}</b> · 位置规范 <b>${r.moved || 0}</b>` +
        ` · 命名规范 <b>${r.filenamed || 0}</b> · 清理空夹 <b>${r.rmdirs || 0}</b>` +
        (partial ? ` · <span class="err-text">失败 ${fail} · 跳过 ${stale} · 写库待处理 ${dbf}</span>` : '') +
        `</div>` +
        (fail ? `<div class="doc-title">失败（${fail} 项）</div><ul class="lib-health-detail">${failRows}</ul>` : '') +
        (stale ? `<div class="doc-title">跳过 / 状态已变化（${stale} 项）</div><ul class="lib-health-detail">${staleRows}</ul>` : '') +
        (dbf ? `<div class="doc-title">写库待处理（${dbf} 项）</div><ul class="lib-health-detail">${dbfRows}</ul>` : '') +
        '<div class="modal-actions">' +
        '<button class="btn accent" data-tidy-action="tidyResetAndPreview">🔄 重新预览</button>' +
        '<button class="btn ghost" data-tidy-action="closeLibModal">关闭</button></div>';
      openLibModal(title, html, { lg: true });
      opClaimModal('tidy-result:' + (job.id || ''));
    }

    function tidyResetAndPreview() {
      _tidyRun = null;
      openTidyPreview();
    }

    async function applyTidy(ids) {
      // 带上预览快照: 执行时后端按内容核对, 计划消失/内容变化的不执行, 避免 id 漂移后误动
      const wanted = new Set(ids.map(Number));
      const expected = (_tidyPlans || [])
        .filter(p => wanted.has(Number(p.id)))
        .map(p => ({ id: p.id, key: p.key || '', type: p.type, from: p.from, to: p.to,
                     files: p.files || [], sources: p.sources || [] }));
      _tidyRun = { state: 'running', planned: false, starting: true };
      openLibModal('🧹 整理文件夹 · 执行中', tidyRunProgressHtml(), { lg: true });
      opClaimModal('tidy-starting');
      const seq = opModalSeq();
      const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
      _tidyStart = waiter;
      try {
        const start = await api('/api/library/tidy/apply/job', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plans: ids, expected }) });
        if (apiErr(start)) throw new Error(apiErr(start));
        if (_tidyStart === waiter) _tidyStart = null;
        const waitSeq = waiter.seq || seq;
        if (!opModalSame(waitSeq)) {
          // 迟到回包: 只保存任务状态并按任务号跟踪, 不接管当前弹窗
          if (start && start.job_id) {
            _tidyRun = { id: start.job_id, state: 'running', planned: false };
            tidyRunWatch(start.job_id);
          } else {
            _tidyRun = { state: 'error', error: (start && start.error) || '整理失败' };
          }
          return;
        }
        if (!start || !start.job_id) throw new Error('服务端没有返回任务号');
        _tidyRun = { id: start.job_id, state: 'running', planned: false };
        opClaimModal('tidy:' + start.job_id);
        tidyRunWatch(start.job_id);
      } catch (e) {
        if (_tidyStart === waiter) _tidyStart = null;
        _tidyRun = { state: 'error', error: e.message };
        if (!opModalSame(waiter.seq || seq)) return;   // 迟到异常不碰当前弹窗
        tidyPaintRun(_tidyRun);
        const actions = document.querySelector('#lib-modal .modal-actions');
        if (actions) actions.innerHTML =
          '<button class="btn ghost" data-tidy-action="closeLibModal">关闭</button>';
        else toast('整理失败: ' + e.message, 'err');
      }
    }

    async function dedupDups() {
      if (!confirm('清理重复副本？每组重复只保留画师文件夹内的一份，其余副本会被删除。')) return;
      try {
        const r = await api('/api/library/dedup', { method: 'POST' });
        if (apiErr(r)) throw new Error(apiErr(r));
        toast(`已清理 ${(r.removed || []).length} 个重复副本，保留 ${(r.kept || []).length} 份 ✓`, 'ok');
        await libSync();
        chkRun('report');
      } catch (e) { toast('清理失败: ' + e.message, 'err'); }
    }

    async function _refreshTidyHint(act, result) {
      // 磁盘核对/作者改名可能带出新整理需求; 作品本地重算不为此扫全库
      const should = (!act || !act.scope || act.scope === 'library')
        || (act.scope === 'author' && Number((result && result.renamed) || 0) > 0);
      if (!should) return 0;
      try {
        const p = await api('/api/library/tidy/preview', { method: 'POST' });
        return Number((p && p.counts && p.counts.total) || 0);
      } catch (e) { return 0; }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-tidy-btn').addEventListener('click', openTidyPreview);
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-tidy-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.tidyAction) {
          case 'openTidyPreview': return openTidyPreview();
          case 'dedupDups': return dedupDups();
          case 'closeLibModal': return closeLibModal();
          case 'tidyAdoptClaim': return tidyAdoptClaim(d.id, d.aid, d.name);
          case 'keepRecord': return toast('已保留数据库记录 —— 直接执行上面的「目录规范」，文件夹名会被改成库里的作者名，这条就不会再出现','ok');
          case 'openTidyLoc': return openTidyLoc(d.value);
          case 'tidyHelpToggle': return tidyHelpToggle(button);
          case 'applyTidySel': return applyTidySel();
          case 'tidyResumeRun': return tidyResumeRun(d.value);
          case 'tidyResetAndPreview': return tidyResetAndPreview();
        }
      });
    }

    return { bind, openTidyPreview, applyTidy, _refreshTidyHint };
  }

  window.VixiqLibraryTidy = { create };
})();
