(function () {
  'use strict';

  function create({
    api, esc, toast, runWithProgress, authorsSelectedIds, selectFailed,
  }) {
    const AUTHORS_FOLLOW = new Map();     // author_id -> {state, checked_at, pending}

    const AUTHORS_FOLLOW_TRIED = new Set();
    const AUTHORS_FOLLOW_INFLIGHT = new Map();

    let AUTHORS_FOLLOW_ACCOUNT = '';
    let _authorsFollowSeq = 0;
    let accountRevision = 0;

    function authorFollowState(aid) {
      if (!/^\d+$/.test(String(aid))) return { state: 'unavailable' };
      return AUTHORS_FOLLOW.get(String(aid)) || { state: 'querying' };
    }

    function authorFollowHtml(aid) {
      const st = authorFollowState(aid);
      if (st.state === 'unavailable') {
        return `<button class="btn ghost icon-btn au-follow is-unavailable" type="button" disabled`
          + ` data-follow-aid="${esc(aid)}"`
          + ` title="非 Pixiv 作者，无法查询关注状态" aria-label="非 Pixiv 作者，无法查询关注状态">—</button>`;
      }
      let icon = '…', title = '正在查询关注状态';
      if (st.state === 'followed') { icon = '♥'; title = '取消关注作者'; }
      else if (st.state === 'not_followed') { icon = '♡'; title = '关注作者'; }
      else if (st.state === 'unknown') { icon = '?'; title = '无法确认关注状态，点击重试'; }
      if (st.pending && st.state !== 'querying') title = '待核对：' + title;
      return `<button class="btn ghost icon-btn au-follow is-${esc(st.state)}${st.pending ? ' is-pending' : ''}"`
        + ` type="button" data-follow-aid="${esc(aid)}" data-follow-state="${esc(st.state)}"`
        + ` data-follow-action="toggleFollowAuthor" data-id="${esc(aid)}"`
        + ` title="${esc(title)}" aria-label="${esc(title)}">${icon}</button>`;
    }

    function paintAuthorFollowBtn(btn, st) {
      if (!btn || !st) return;
      if (st.state === 'unavailable') return;
      const map = {
        followed: ['♥', '取消关注作者'],
        not_followed: ['♡', '关注作者'],
        unknown: ['?', '无法确认关注状态，点击重试'],
        querying: ['…', '正在查询关注状态'],
      };
      const pair = map[st.state] || map.unknown;
      btn.textContent = pair[0];
      btn.dataset.followState = st.state;
      btn.className = 'btn ghost icon-btn au-follow is-' + st.state
        + (st.pending ? ' is-pending' : '');
      const title = (st.pending && st.state !== 'querying' ? '待核对：' : '') + pair[1];
      btn.title = title;
      btn.setAttribute('aria-label', title);
    }

    function authorsOnAccountChanged(accountKey) {
      const key = String(accountKey || 'local');
      if (!AUTHORS_FOLLOW_ACCOUNT) { AUTHORS_FOLLOW_ACCOUNT = key; return; }
      if (key === AUTHORS_FOLLOW_ACCOUNT) return;
      // 换账号/退出: 上一个账号的关注状态不能继续显示
      accountRevision++;
      AUTHORS_FOLLOW_ACCOUNT = key;
      AUTHORS_FOLLOW.clear();
      AUTHORS_FOLLOW_TRIED.clear();
      AUTHORS_FOLLOW_INFLIGHT.clear();
      _authorsFollowSeq += 1;
      document.querySelectorAll('.au-follow[data-follow-aid]').forEach(b => {
        if (/^\d+$/.test(String(b.dataset.followAid))) {
          paintAuthorFollowBtn(b, { state: 'querying' });
        }
      });
      document.querySelectorAll('[data-follow-aid]:not(.au-follow)').forEach(b => {
        delete b.dataset.followInit;
        paintFollowBtn(b, false);
      });
      hydrateAuthorFollowStates();
    }

    async function _authorPool(items, limit, worker) {
      let i = 0;
      const n = Math.max(1, Math.min(limit, items.length));
      const runners = Array.from({ length: n }, async () => {
        while (i < items.length) {
          const item = items[i++];
          await worker(item);
        }
      });
      await Promise.all(runners);
    }

    async function authorsFollowAccount() {
      if (AUTHORS_FOLLOW_ACCOUNT) return AUTHORS_FOLLOW_ACCOUNT;
      try {
        const r = await api('/api/authors/follow-state?ids=');
        if (!AUTHORS_FOLLOW_ACCOUNT) AUTHORS_FOLLOW_ACCOUNT = String((r && r.account) || '');
      } catch (e) { /* 账号未知时保持空, 由调用方按未知处理 */ }
      return AUTHORS_FOLLOW_ACCOUNT;
    }

    async function hydrateAuthorFollowStates() {
      const btns = Array.from(document.querySelectorAll(
        '.au-follow[data-follow-aid]'))
        .filter(b => /^\d+$/.test(String(b.dataset.followAid)));
      const ids = Array.from(new Set(btns.map(b => String(b.dataset.followAid))));
      if (!ids.length) return;
      const seq = ++_authorsFollowSeq;
      ids.forEach(id => {
        if (!AUTHORS_FOLLOW.has(id)) AUTHORS_FOLLOW.set(id, { state: 'querying' });
      });
      btns.forEach(b => paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid))));
      try {
        const r = await api('/api/authors/follow-state?ids='
          + encodeURIComponent(ids.join(',')));
        if (seq !== _authorsFollowSeq) return;
        const acc = String((r && r.account) || '');
        if (AUTHORS_FOLLOW_ACCOUNT && acc !== AUTHORS_FOLLOW_ACCOUNT) {
          accountRevision++;
          // 换账号/退出: 上一个账号的状态和未完成查询都不能继续使用
          AUTHORS_FOLLOW.clear();
          AUTHORS_FOLLOW_TRIED.clear();
          AUTHORS_FOLLOW_INFLIGHT.clear();
          ids.forEach(id => AUTHORS_FOLLOW.set(id, { state: 'querying' }));
        }
        AUTHORS_FOLLOW_ACCOUNT = acc;
        const items = (r && r.items) || {};
        ids.forEach(id => {
          if (items[id]) {
            AUTHORS_FOLLOW.set(id, {
              state: items[id].state,
              checked_at: items[id].checked_at || '',
              pending: false,
            });
          } else if (!AUTHORS_FOLLOW_TRIED.has(id)) {
            AUTHORS_FOLLOW.set(id, { state: 'querying' });
          }
        });
      } catch (e) {
        if (seq !== _authorsFollowSeq) return;
        ids.forEach(id => {
          const cur = AUTHORS_FOLLOW.get(id) || {};
          AUTHORS_FOLLOW.set(id, {
            state: (cur.state === 'followed' || cur.state === 'not_followed')
              ? cur.state : 'unknown',
            checked_at: cur.checked_at || '',
            pending: true,
          });
        });
      }
      if (seq !== _authorsFollowSeq) return;
      btns.forEach(b => paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid))));
      // 同账号重绘时沿用在途查询, 不重复发; 旧回包会更新当前仍可见的按钮。
      const todo = ids.filter(id => !AUTHORS_FOLLOW_INFLIGHT.has(id)
        && !AUTHORS_FOLLOW_TRIED.has(id)
        && (AUTHORS_FOLLOW.get(id) || {}).state === 'querying');
      await _authorPool(todo, 3, async (id) => {
        if (AUTHORS_FOLLOW_INFLIGHT.has(id)) return;
        const reqAccount = AUTHORS_FOLLOW_ACCOUNT;
        const revision = accountRevision;
        const task = (async () => {
          try {
            const st = await api('/api/pixiv/follow-status?author_id='
              + encodeURIComponent(id)
              + '&account=' + encodeURIComponent(reqAccount));
            if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== reqAccount) return;
            if (st && st.ok && !st.account_changed) {
              AUTHORS_FOLLOW.set(id, {
                state: st.followed ? 'followed' : 'not_followed',
                checked_at: new Date().toISOString(), pending: false,
              });
            } else {
              const cur = AUTHORS_FOLLOW.get(id) || {};
              AUTHORS_FOLLOW.set(id, {
                state: (cur.state === 'followed' || cur.state === 'not_followed')
                  ? cur.state : 'unknown',
                checked_at: cur.checked_at || '', pending: true,
              });
              AUTHORS_FOLLOW_TRIED.add(id);
            }
          } catch (e) {
            if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== reqAccount) return;
            const cur = AUTHORS_FOLLOW.get(id) || {};
            AUTHORS_FOLLOW.set(id, {
              state: (cur.state === 'followed' || cur.state === 'not_followed')
                ? cur.state : 'unknown',
              checked_at: cur.checked_at || '', pending: true,
            });
            AUTHORS_FOLLOW_TRIED.add(id);
          } finally {
            if (AUTHORS_FOLLOW_INFLIGHT.get(id) === task) {
              AUTHORS_FOLLOW_INFLIGHT.delete(id);
            }
            document.querySelectorAll(`#authors-result [data-follow-aid="${id}"]`)
              .forEach(b => paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(id)));
          }
        })();
        AUTHORS_FOLLOW_INFLIGHT.set(id, task);
        await task;
      });
    }

    async function authorsBatchFollow(wantFollow) {
      const ids = authorsSelectedIds();
      if (!ids.length) { toast('请先勾选作者', 'info'); return; }
      const pixiv = ids.filter(id => /^\d+$/.test(id));
      const nonPixiv = ids.length - pixiv.length;
      if (!pixiv.length) { toast('所选作者都不是 Pixiv 作者，无法关注', 'info'); return; }
      const revision = accountRevision;
      const batchAccount = await authorsFollowAccount();
      if (revision !== accountRevision) return;
      await runWithProgress({
        key: 'author-follow-batch', host: '#op-progress-host',
        label: wantFollow ? '关注作者' : '取消关注作者', unit: '位',
        scanText: wantFollow ? '正在核对并关注所选作者…' : '正在核对并取消关注所选作者…',
        request: {
          run: async ({ report }) => {
            let ok = 0, skip = nonPixiv, fail = 0, notRun = 0;
            const failIds = [], notRunIds = [];
            for (let i = 0; i < pixiv.length; i += 1) {
              const id = pixiv[i];
              if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
                notRun = pixiv.length - i;
                notRunIds.push(...pixiv.slice(i));
                break;
              }
              report({ stage: '正在处理', done: i, total: pixiv.length, current: id });
              let state = (AUTHORS_FOLLOW.get(id) || {}).state || '';
              if (state !== 'followed' && state !== 'not_followed') {
                try {
                  const q = await api('/api/pixiv/follow-status?author_id='
                    + encodeURIComponent(id)
                    + '&account=' + encodeURIComponent(batchAccount));
                  if (q && q.account_changed) {
                    notRun = pixiv.length - i;
                    notRunIds.push(...pixiv.slice(i));
                    break;
                  }
                  if (!q || q.ok === false) throw new Error((q && q.error) || '无法确认关注状态');
                  if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
                    notRun = pixiv.length - i;
                    notRunIds.push(...pixiv.slice(i));
                    break;
                  }
                  state = q.followed ? 'followed' : 'not_followed';
                  AUTHORS_FOLLOW.set(id, {
                    state, checked_at: new Date().toISOString(), pending: false,
                  });
                } catch (e) {
                  fail += 1; failIds.push(id);
                  report({ done: i + 1, total: pixiv.length, current: id });
                  continue;
                }
              }
              if ((wantFollow && state === 'followed')
                  || (!wantFollow && state === 'not_followed')) {
                skip += 1;
                report({ done: i + 1, total: pixiv.length, current: id });
                continue;
              }
              try {
                if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
                  notRun = pixiv.length - i;
                  notRunIds.push(...pixiv.slice(i));
                  break;
                }
                const r = await api('/api/pixiv/follow', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ author_id: id, follow: wantFollow,
                                         account: batchAccount }),
                });
                if (r?.account_changed || revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
                  if (r?.ok) ok += 1;
                  else { fail += 1; failIds.push(id); }
                  notRun = pixiv.length - i - 1;
                  notRunIds.push(...pixiv.slice(i + 1));
                  break;
                }
                if (!r || r.ok === false) throw new Error((r && r.error) || '操作失败');
                AUTHORS_FOLLOW.set(id, {
                  state: wantFollow ? 'followed' : 'not_followed',
                  checked_at: new Date().toISOString(), pending: false,
                });
                ok += 1;
              } catch (e) {
                fail += 1; failIds.push(id);
              }
              report({ done: i + 1, total: pixiv.length, current: id });
            }
            return { ok, skip, fail, failIds, notRun, notRunIds, total: pixiv.length };
          },
          timeout: 600000,
        },
        onDone: (res) => {
          document.querySelectorAll('#authors-result .au-follow').forEach(b => {
            paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid)));
          });
          if (revision === accountRevision && res.failIds.length) {
            // 失败项保留为当前勾选, 再点一次只重试失败项
            selectFailed(res.failIds);
          }
          toast(`成功 ${res.ok} 位，跳过 ${res.skip} 位，失败 ${res.fail} 位`
            + (res.notRun ? `，未执行 ${res.notRun} 位（账号已切换）` : '')
            + (res.failIds.length ? `（失败：${res.failIds.join('、')}）` : ''),
            (res.fail || res.notRun) ? 'err' : 'ok');
        },
        onError: (e) => toast('批量关注失败: ' + e.message, 'err'),
      });
    }

    async function authorsRefreshAllFollow() {
      const revision = accountRevision;
      const account = await authorsFollowAccount();
      let targets = null;
      try {
        targets = await api('/api/library/author-follow-targets');
      } catch (e) {
        toast('读取全库作者失败: ' + e.message, 'err');
        return;
      }
      const ids = (targets && targets.ids) || [];
      if (!ids.length) { toast('全库没有可核对的 Pixiv 作者', 'info'); return; }
      if (!confirm(`将核对全库 ${ids.length} 位 Pixiv 作者的关注状态。\n\n`
        + '只更新关注状态；不改作者名、不移动文件夹、不取消关注。')) return;
      await runWithProgress({
        key: 'author-follow-refresh-all', host: '#op-progress-host',
        label: '刷新全部作者状态', unit: '位',
        scanText: `正在核对全库 ${ids.length} 位作者…`,
        request: {
          run: async ({ report }) => {
            let ok = 0, fail = 0;
            await _authorPool(ids, 3, async (id) => {
              if (revision !== accountRevision) { fail++; return; }
              try {
                const q = await api('/api/pixiv/follow-status?author_id='
                  + encodeURIComponent(id) + '&account=' + encodeURIComponent(account));
                if (revision === accountRevision && q?.ok && !q.account_changed) {
                  AUTHORS_FOLLOW.set(id, {
                    state: q.followed ? 'followed' : 'not_followed',
                    checked_at: new Date().toISOString(), pending: false,
                  });
                  ok += 1;
                } else {
                  fail += 1;
                }
              } catch (e) { fail += 1; }
              report({ done: ok + fail, total: ids.length, current: id });
            });
            return { ok, fail, total: ids.length };
          },
          timeout: 900000,
        },
        onDone: (res) => {
          document.querySelectorAll('#authors-result .au-follow').forEach(b => {
            paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid)));
          });
          toast(`已核对 ${res.total} 位：成功 ${res.ok} 位，失败 ${res.fail} 位`,
            res.fail ? 'err' : 'ok');
        },
        onError: (e) => toast('刷新全部作者状态失败: ' + e.message, 'err'),
      });
    }

    // ===== 关注画师 (「增加关注该作者的按钮」) =====
    // 状态不预取也行: 点一下先查当前关注状态, 已关注→二次确认后取关, 未关注→直接关注。
    // 这样绝不会出现"以为在关注, 结果反而取关"。
    function paintFollowBtn(btn, followed) {
      if (!btn) return;
      const icon = followed ? '♥' : '♡';
      const iconOnly = btn.dataset.followIcon === '1';
      btn.textContent = iconOnly ? icon : (icon + (followed ? ' 已关注' : ' 关注'));
      btn.classList.toggle('accent', !followed);
      btn.title = followed ? '已关注（点击可取消关注）' : '关注这位画师（pixiv 账号）';
    }

    async function toggleFollowAuthor(authorId, btn) {
      const aid = String(authorId || '').trim();
      if (!aid) return;
      if (btn && btn.disabled) return;
      const revision = accountRevision;
      if (btn) btn.disabled = true;
      try {
        const account = await authorsFollowAccount();
        const cached = AUTHORS_FOLLOW.get(aid) || {};
        let state = (cached.state === 'followed' || cached.state === 'not_followed')
          ? cached.state : '';
        if (!state) {
          const st = await api('/api/pixiv/follow-status?author_id='
            + encodeURIComponent(aid)
            + '&account=' + encodeURIComponent(account));
          if (st && st.account_changed) throw new Error('账号已切换，请重试');
          if (st && st.ok === false) throw new Error(st.error || '无法确认关注状态');
          state = (st && st.followed) ? 'followed' : 'not_followed';
          if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== account) throw new Error('账号已切换，请重试');
          AUTHORS_FOLLOW.set(aid, {
            state, checked_at: new Date().toISOString(), pending: false,
          });
        }
        const wantFollow = state !== 'followed';
        if (!wantFollow && !confirm(`取消关注这位画师？\n\npixiv 用户 ${aid}\n（取消后其新作品不再出现在关注动态里）`)) return;
        if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== account) throw new Error('账号已切换，未执行');
        const r = await api('/api/pixiv/follow', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ author_id: aid, follow: wantFollow, account }),
        });
        if (r && r.account_changed) {
          toast('关注已完成；账号已切换，后续项未执行', 'info');
          return;
        }
        if (r && r.ok === false) throw new Error(r.error || '操作失败');
        if (revision !== accountRevision || AUTHORS_FOLLOW_ACCOUNT !== account) {
          toast('关注已完成；账号已切换，界面按新账号重新核对', 'info');
          return;
        }
        const now = !!(r && r.followed);
        AUTHORS_FOLLOW.set(aid, {
          state: now ? 'followed' : 'not_followed',
          checked_at: new Date().toISOString(), pending: false,
        });
        document.querySelectorAll(`[data-follow-aid="${aid}"]`).forEach(b => {
          if (b.classList.contains('au-follow')) {
            paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(aid));
          } else {
            paintFollowBtn(b, now);
          }
        });
        toast(now ? `✅ 已关注 pixiv 用户 ${aid}` : `↩ 已取消关注 ${aid}`, 'ok');
      } catch (e) {
        if (revision !== accountRevision) return;
        const cur = AUTHORS_FOLLOW.get(aid) || {};
        AUTHORS_FOLLOW.set(aid, {
          state: (cur.state === 'followed' || cur.state === 'not_followed')
            ? cur.state : 'unknown',
          checked_at: cur.checked_at || '',
          pending: true,
        });
        document.querySelectorAll(`[data-follow-aid="${aid}"]`).forEach(b => {
          if (b.classList.contains('au-follow')) {
            paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(aid));
          }
        });
        toast('关注操作失败（已保留最后确认状态，待核对）: ' + (e.message || e), 'err');
      } finally { if (btn) btn.disabled = false; }
    }

    // 预取关注状态 (只对"确定到某一位作者"的结果用, 见 renderSearch 末尾)
    async function hydrateFollowButtons(root, enabled) {
      if (!enabled || !root) return;
      const btns = Array.from(root.querySelectorAll('[data-follow-aid]'));
      const revision = accountRevision;
      for (const b of btns) {
        if (revision !== accountRevision) return;
        if (b.dataset.followInit) continue;
        b.dataset.followInit = '1';
        try {
          const st = await api('/api/pixiv/follow-status?author_id='
            + encodeURIComponent(b.dataset.followAid));
          if (revision === accountRevision && st?.ok && !st.account_changed && !b.disabled) paintFollowBtn(b, !!st.followed);
        } catch (e) { /* 未登录/网络失败: 保持默认「♡ 关注」, 点一下会给出明确提示 */ }
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;

      document.addEventListener('click', event => {
        const el = event.target.closest?.('[data-follow-action]');
        if (!el || el.disabled) return;
        const d = el.dataset;
        switch (d.followAction) {
          case 'toggleFollowAuthor': return toggleFollowAuthor(d.id, el);
        }
      });
    }

    return { authorFollowHtml, authorsOnAccountChanged, hydrateAuthorFollowStates, authorsBatchFollow, authorsRefreshAllFollow, toggleFollowAuthor, hydrateFollowButtons, bind };
  }

  window.VixiqAuthorFollow = { create };
})();
