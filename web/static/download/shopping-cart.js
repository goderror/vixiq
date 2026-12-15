(function () {
  'use strict';

  function create({
    $, api, apiErr, toast, runWithProgress, librarySelection, libSelectionContext, canRedownload,
    syncLibSelUI, setLastAction, closeLibRedownload, autoStartDownload, markQueued,
  }) {
    const pending = new Set();

    async function enqueue(body, onAdded) {
      const author = body.item_type === 'author_all';
      const id = author ? body.author_id : body.artwork_id;
      const key = body.item_type + ':' + id;
      if (pending.has(key)) {
        toast('正在提交，请勿重复添加', 'info');
        return;
      }
      pending.add(key);
      try {
        const r = await api('/api/cart', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (r?.reason === 'in_queue') {
          markQueued(id, author);
          toast(author ? '⏳ 该作者的全部作品任务已在下载列表中，无需重复添加'
                       : '⏳ 该作品已在下载列表中，无需重复添加', 'info');
          return;
        }
        if (r?.reason === 'already_downloaded') {
          markQueued(id, author, 'downloaded');
          toast('✓ 该作品已入库！', 'info');
          return;
        }
        if (r?.status !== 'ok' || r.reason !== 'added') {
          throw new Error(r?.text || apiErr(r) || '任务未被受理');
        }
        markQueued(id, author);
        if (onAdded) onAdded();
        else toast('已加入清单，自动开始下载 ⬇', 'ok');
        await autoStartDownload();
      } catch (e) { toast('加入清单失败: ' + e.message, 'err'); }
      finally { pending.delete(key); }
    }

    function addArtworkToCart(a) {
      return enqueue({
        item_type: 'artwork', title: `#${a.artwork_id} ${a.title || ''}`,
        author_id: a.author_id || null, author_name: a.author_name || null,
        artwork_id: a.artwork_id, page_count: a.page_count || a.total_pages || 1,
      });
    }

    function addAuthorToCart(a) {
      return enqueue({
        item_type: 'author_all', title: `作者主页全部: ${a.name} (${a.author_id})`,
        author_id: a.author_id, author_name: a.name,
      });
    }

    // 页码来自当前大图，只有成功入队后才清除勾选并更新条带。
    function addPages({ pns, pages, blocked, aid, art, picked, renderStrip }) {
      const asked = (pns || []).map((n) => pages.find((p) => p.page_num === Number(n)))
        .filter(Boolean);
      const nums = [];
      asked.forEach((pg) => {
        if (!blocked(pg) && nums.indexOf(pg.page_num) < 0) nums.push(pg.page_num);
      });
      if (!nums.length) {
        // 说清为什么点不动 (同一个作品连点第二次时, 要的是「已在清单」而不是一句空话)
        if (asked.some((pg) => pg.status === 'in_queue')) {
          toast('⏳ 该作品已在下载列表中，无需重复添加', 'info');
        } else if (asked.some((pg) => pg.status === 1)) {
          toast('✓ 该页已入库', 'info');
        } else {
          toast('没有可下载的页', 'info');
        }
        return;
      }
      return enqueue({
        item_type: 'artwork', artwork_id: aid,
        author_id: art?.author_id || null, author_name: art?.author_name || null,
        title: '#' + aid + ' ' + (art?.title || ''),
        page_count: art?.page_count || pages.length, pages: nums,
      }, () => {
        nums.forEach(n => {
          const pg = pages.find(p => p.page_num === n);
          if (pg) pg.status = 'in_queue';
        });
        picked.clear();
        renderStrip();
        toast('已加入清单，本次只下 ' + nums.length + ' 页 ⬇', 'ok');
      });
    }

    // ➕ 批量加入清单: 选中作品 → 批量入队并自动开始下载 (图片视图按张选中归并到所属作品去重)
    async function libBatchAddCart() {
      const keys = librarySelection.keys();
      if (!keys.length) return;
      const loaded = libSelectionContext();
      const byKey = {};
      loaded.forEach(w => { byKey[w._key] = w; });
      const artMap = new Map(); // 按作品去重，图片视图选择同作品多张图也只下载一次。
      let skipForeign = 0;
      keys.forEach(k => {
        const w = byKey[k] || {};
        const aid = w.artwork_id || (k.indexOf('|') >= 0 ? k.split('|')[0] : k);
        if (!aid || artMap.has(aid)) return;
        if (!/^\d+$/.test(String(aid)) || !canRedownload(w)) { skipForeign++; return; }
        artMap.set(aid, {
          artwork_id: aid,
          title: w.title || '',
          author_id: w.author_id || null,
          author_name: w.author_name || null,
          page_count: (w.page_count != null ? w.page_count : w.total_pages) || 1,
        });
      });
      const items = [...artMap.values()];
      if (!items.length) { toast('补完作品仅支持有效的 Pixiv 作品', 'info'); return; }
      await runWithProgress({
        key: 'lib-batch-addcart', host: '#op-progress-host',
        label: '补完作品', unit: '个', scanText: '正在加入下载清单…',
        request: {
          run: () => api('/api/cart/batch-add', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items }) }),
          timeout: 180000,
          validate: r => (r?.status !== 'ok')
            ? (apiErr(r) || '补完作品失败') : '',
        },
        onDone: async (r) => {
          const parts = [];
          if (r.added) parts.push(`新加入 ${r.added} 个`);
          if (r.already_downloaded) parts.push(`已下载 ${r.already_downloaded} 个（跳过）`);
          if (r.in_queue) parts.push(`已在下载列表 ${r.in_queue} 个（跳过）`);
          if (r.invalid) parts.push(`无效 ${r.invalid} 个`);
          if (skipForeign) parts.push(`非 pixiv 来源 ${skipForeign} 个未加入`);
          if (r.added > 0) {
            toast('已加入清单，自动开始下载 ⬇（' + parts.join('，') + '）', 'ok');
            await autoStartDownload();
          } else {
            // 全部已在库/在队列: 用 info 色, 与「成功新增并开始下载」的绿色区分
            toast('✓ 没有新任务：' + parts.join('，'), 'info');
          }
          librarySelection.clear(); syncLibSelUI();
          setLastAction('library', [], '刚加入的下载任务');
        },
        onError: (e) => toast('补完作品失败: ' + e.message, 'err'),
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-batch-addcart').addEventListener('click', libBatchAddCart);
      $('#lib-batch-addcart').addEventListener('click', () => closeLibRedownload());
    }

    return { bind, addArtworkToCart, addAuthorToCart, addPages, libBatchAddCart };
  }

  window.VixiqShoppingCart = { create };
})();
