const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const MODULE_PATH = path.join(__dirname, '../../web/static/library/library-catalog.js');
const source = fs.readFileSync(MODULE_PATH, 'utf8');

function makeEl() {
  const listeners = new Map();
  return {
    innerHTML: '', style: {}, textContent: '', value: '', _libSig: '',
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    getListenerCount(type) { return (listeners.get(type) || []).length; },
    fire(type, ev) { (listeners.get(type) || []).slice().forEach(fn => fn(ev)); },
    querySelector() { return null; },
    scrollIntoView() {},
  };
}

function createHarness(opts = {}) {
  const els = new Map();
  const top = makeEl(), bottom = makeEl(), topInner = makeEl();
  const $ = (sel) => {
    if (sel === '#lib-pager-top .pager-inner') return opts.topHasInner === false ? null : topInner;
    if (sel === '#lib-pager-top') return top;
    if (sel === '#lib-pager-bottom') return bottom;
    if (!els.has(sel)) els.set(sel, makeEl());
    return els.get(sel);
  };
  const searchInput = $('#lib-search-input');
  searchInput.value = opts.searchValue || '';
  const result = $('#lib-result');
  result.querySelector = () => (opts.hasList || ['WG', 'WL', 'IG', 'IL'].includes(result.innerHTML) ? {} : null);

  const state = {
    libView: opts.libView || 'grid',
    libDataView: opts.libDataView || 'artwork',
    libFilters: opts.libFilters || {},
    libOnlyAid: opts.libOnlyAid || null,
    safemode: !!opts.safemode,
  };
  const h = { state, calls: [], renders: { worksList: 0, worksGrid: 0, imageList: 0, imageGrid: 0, decorate: 0, syncSel: 0, toasts: [], scrolls: [] } };
  const apiResponse = opts.apiResponse || (() => Promise.resolve({ items: [], total: 0 }));
  const sandbox = {
    console, setTimeout, clearTimeout, Promise, JSON, URLSearchParams, scrollY: 123,
    scrollTo(x, y) { h.renders.scrolls.push([x, y]); },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(source, ctx, { filename: 'library/library-catalog.js' });
  h.instance = ctx.VixiqLibraryCatalog.create({
    $, api: (url) => { h.calls.push(url); return apiResponse(url); },
    toast: (...a) => h.renders.toasts.push(a),
    fmtSize: (v) => 'SZ(' + v + ')',
    getState: () => state,
    renderWorksList: () => { h.renders.worksList++; return 'WL'; },
    renderWorksGrid: () => { h.renders.worksGrid++; return 'WG'; },
    renderImageList: () => { h.renders.imageList++; return 'IL'; },
    renderImageGrid: () => { h.renders.imageGrid++; return 'IG'; },
    decorateCartButtons: () => { h.renders.decorate++; },
    syncLibSelUI: () => { h.renders.syncSel++; },
    pageSize: opts.pageSize,
  });
  Object.assign(h, { els, top, bottom, topInner, searchInput, result });
  h.params = () => new URLSearchParams(h.calls[h.calls.length - 1].split('?')[1]);
  return h;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('1 组合筛选 · limit 字符串 · 搜索框值', async () => {
  const h = createHarness({ searchValue: '  hello world ', pageSize: 60, libFilters: {
    q: 'ignored', type: 'art', status: 'ok', source: 'src', r18: '1', ai: 'ai', author: '7',
    authors: ['1', '2', '3'], tag: 'tagx', tagCategory: 'cat', missing: true, missingMode: 'file', sort: 'name', order: 'asc' } });
  await h.instance.loadLibrary({});
  assert.ok(h.calls[0].startsWith('/api/library/items?'));
  const p = h.params();
  assert.strictEqual(p.get('q'), 'hello world');
  assert.strictEqual(p.get('type'), 'art');
  assert.strictEqual(p.get('status'), 'ok');
  assert.strictEqual(p.get('source'), 'src');
  assert.strictEqual(p.get('r18'), '1');
  assert.strictEqual(p.get('ai'), 'ai');
  assert.strictEqual(p.get('author_id'), '7');
  assert.strictEqual(p.get('author_ids'), '1,2,3');
  assert.strictEqual(p.get('tag'), 'tagx');
  assert.strictEqual(p.get('tag_category'), 'cat');
  assert.strictEqual(p.get('missing'), '1');
  assert.strictEqual(p.get('file_missing'), '1');
  assert.strictEqual(p.get('deleted'), '');
  assert.strictEqual(p.get('view'), 'artwork');
  assert.strictEqual(p.get('limit'), '60');
  assert.strictEqual(p.get('offset'), '0');
});

test('1b missingMode=deleted 只置 deleted', async () => {
  const h = createHarness({ libFilters: { missing: false, missingMode: 'deleted' } });
  await h.instance.loadLibrary({});
  const p = h.params();
  assert.strictEqual(p.get('missing'), '');
  assert.strictEqual(p.get('file_missing'), '');
  assert.strictEqual(p.get('deleted'), '1');
});

test('2 only 单作品绕过其它筛选 · r18 为空', async () => {
  const h = createHarness({ libOnlyAid: '5', libFilters: { q: 'x', r18: '1', type: 'art' } });
  await h.instance.loadLibrary({});
  const p = h.params();
  assert.strictEqual(p.get('only'), '5');
  assert.strictEqual(p.get('r18'), '');
  assert.strictEqual(p.get('type'), null);
  assert.strictEqual(p.get('view'), 'artwork');
});

test('3 图片视图 _key = 作品id|页码', async () => {
  const items = [{ artwork_id: 5, page_num: 2 }, { artwork_id: 5, page_num: null }];
  const h = createHarness({ libDataView: 'image', apiResponse: () => Promise.resolve({ items, total: 2 }) });
  await h.instance.loadLibrary({});
  assert.strictEqual(h.params().get('view'), 'image');
  assert.deepStrictEqual(h.result._lastItems.map(i => i._key), ['5|2', '5|0']);
  assert.strictEqual(h.result._rawItems, items);
});

test('4 指纹: 数据不变不重画 · force/safemode/视图变化重画', async () => {
  const h = createHarness({ apiResponse: () => Promise.resolve({ items: [{ artwork_id: 1 }], total: 1 }) });
  await h.instance.loadLibrary({});
  assert.strictEqual(h.renders.worksGrid, 1);
  assert.strictEqual(h.renders.decorate, 1);
  await h.instance.loadLibrary({});
  assert.strictEqual(h.renders.worksGrid, 1);
  await h.instance.loadLibrary({ force: true });
  assert.strictEqual(h.renders.worksGrid, 2);
  h.state.safemode = true;
  await h.instance.loadLibrary({});
  assert.strictEqual(h.renders.worksGrid, 3);
  h.state.libView = 'list';
  await h.instance.loadLibrary({});
  assert.strictEqual(h.renders.worksList, 1);
});

test('5 静默刷新调 scrollTo · 首次/forceLoading 非静默', async () => {
  const h = createHarness({ apiResponse: () => Promise.resolve({ items: [{ artwork_id: 1 }], total: 1 }) });
  const first = h.instance.loadLibrary();
  assert.strictEqual(h.result.innerHTML, '<div class="hint">加载中…</div>');
  await first;
  assert.strictEqual(h.result.innerHTML, 'WG');
  assert.deepStrictEqual(h.renders.scrolls, []);
  await h.instance.loadLibrary({});
  assert.deepStrictEqual(h.renders.scrolls, [[0, 123]]);
  const forced = h.instance.loadLibrary({ forceLoading: true });
  assert.strictEqual(h.result.innerHTML, '<div class="hint">加载中…</div>');
  await forced;
  assert.strictEqual(h.result.innerHTML, 'WG');
  assert.strictEqual(h.renders.scrolls.length, 1);
  assert.strictEqual(h.renders.syncSel, 3);
});

test('6 顶部无 inner 时整块回退写 pager-inner', async () => {
  const h = createHarness({ topHasInner: false });
  await h.instance.loadLibrary({});
  assert.ok(h.top.innerHTML.includes('<div class="pager-inner">'));
  assert.ok(h.top.innerHTML.includes('共 0 个作品 · 0 张图片'));
  assert.strictEqual(h.topInner.innerHTML, '');
});

test('7 顶部有 inner 时只写 inner, 不动整块', async () => {
  const h = createHarness({});
  await h.instance.loadLibrary({});
  assert.strictEqual(h.top.innerHTML, '');
  assert.ok(h.topInner.innerHTML.includes('class="pager-info"'));
  assert.ok(h.bottom.innerHTML.includes('<div class="pager-inner">'));
});

test('8 加载失败非静默写容器 / 静默 toast', async () => {
  const h = createHarness({ apiResponse: () => Promise.reject(new Error('x')) });
  await h.instance.loadLibrary({});
  assert.strictEqual(h.result.innerHTML, '<div class="hint">加载失败。</div>');
  const h2 = createHarness({ hasList: true, apiResponse: () => Promise.reject(new Error('y')) });
  await h2.instance.loadLibrary({});
  assert.deepStrictEqual(h2.renders.toasts, [['刷新失败: y', 'err']]);
});

test('9 分页点击/Enter 监听真实生效, 重复刷新不重复绑定', async () => {
  const h = createHarness({ pageSize: 10,
    apiResponse: () => Promise.resolve({ items: [], total: 100, counts: { artworks: 100, images: 70 } }) });
  await h.instance.loadLibrary({});
  await h.instance.loadLibrary({});
  await h.instance.loadLibrary({});
  assert.strictEqual(h.top.getListenerCount('click'), 1);
  assert.strictEqual(h.bottom.getListenerCount('click'), 1);
  assert.strictEqual(h.top.getListenerCount('keydown'), 1);
  assert.strictEqual(h.bottom.getListenerCount('keydown'), 1);
  assert.ok(h.bottom.innerHTML.includes('共 100 个作品 · 70 张图片'));
  h.top.fire('click', { target: { closest: () => ({ disabled: false, dataset: { libPage: '3' } }) } });
  await new Promise(r => setTimeout(r, 0));
  assert.strictEqual(h.params().get('offset'), '20');
  assert.strictEqual(h.instance.getPageInfo().page, 3);
  h.bottom.fire('keydown', { key: 'Enter', target: { matches: () => true, value: '99' } });
  await new Promise(r => setTimeout(r, 0));
  assert.strictEqual(h.instance.getPageInfo().page, 10);
  assert.strictEqual(h.params().get('offset'), '90');
  const input = { value: 'abc' };
  h.top.fire('keydown', { key: 'Enter', target: { matches: () => true, get value() { return input.value; }, set value(v) { input.value = v; } } });
  assert.strictEqual(input.value, 10);
});

test('10 getPageInfo 快照 · counts 回退', async () => {
  const h = createHarness({ pageSize: 10, apiResponse: () => Promise.resolve({ items: [], total: 25, counts: { artworks: 25, images: 50 } }) });
  await h.instance.loadLibrary({});
  const a = h.instance.getPageInfo();
  assert.deepStrictEqual(structuredClone(a), { page: 1, pages: 3, total: 25, counts: { artworks: 25, images: 50 } });
  a.page = 9; a.counts.artworks = 0;
  const b = h.instance.getPageInfo();
  assert.notStrictEqual(a, b);
  assert.strictEqual(b.page, 1);
  assert.strictEqual(b.counts.artworks, 25);
  const h2 = createHarness({ libDataView: 'image', apiResponse: () => Promise.resolve({ items: [], total: 4 }) });
  await h2.instance.loadLibrary({});
  assert.deepStrictEqual({ ...h2.instance.getPageInfo().counts }, { artworks: 0, images: 4 });
});

test('11 stats 乱序: 旧成功/旧失败不覆盖最新', async () => {
  const r = [];
  const h = createHarness({ apiResponse: () => new Promise((res, rej) => r.push({ res, rej })) });
  const p1 = h.instance.loadStats(), p2 = h.instance.loadStats();
  r[1].res({ total_artworks: 7, total_pages: 8, total_authors: 9, disk_size_bytes: 10, missing_metadata: 2 });
  await p2;
  const html = h.els.get('#lib-stats').innerHTML;
  assert.ok(html.includes('SZ(10)') && html.includes('>9<'));
  assert.strictEqual(h.els.get('#lib-missing-hint').style.display, '');
  assert.ok(h.els.get('#lib-missing-hint').textContent.includes('有 2 个作品'));
  r[0].res({ total_artworks: 999, disk_size_bytes: 1, missing_metadata: 0 });
  await p1;
  assert.strictEqual(h.els.get('#lib-stats').innerHTML, html);
  assert.ok(h.els.get('#lib-missing-hint').textContent.includes('有 2 个作品'));

  const stale = h.instance.loadStats(), fresh = h.instance.loadStats();
  r[3].res({ total_artworks: 7, total_pages: 8, total_authors: 9, disk_size_bytes: 10, missing_metadata: 2 });
  await fresh;
  r[2].rej(new Error('stale'));
  await stale;
  assert.strictEqual(h.els.get('#lib-stats').innerHTML, html);

  const t = [];
  const h2 = createHarness({ apiResponse: () => new Promise((res, rej) => t.push({ res, rej })) });
  const q1 = h2.instance.loadStats(), q2 = h2.instance.loadStats();
  t[1].rej(new Error('boom'));
  await q2;
  assert.ok(h2.els.get('#lib-stats').innerHTML.includes('统计读取失败'));
  t[0].res({ total_artworks: 1, missing_metadata: 3 });
  await q1;
  assert.ok(h2.els.get('#lib-stats').innerHTML.includes('统计读取失败'));

  const h3 = createHarness({ apiResponse: () => Promise.resolve({ total_artworks: 1, missing_metadata: 0 }) });
  await h3.instance.loadStats();
  assert.strictEqual(h3.els.get('#lib-missing-hint').style.display, 'none');
});

test('12 页码越界回落到末页', async () => {
  const offsets = [];
  const h = createHarness({ pageSize: 10,
    apiResponse: (url) => {
      const p = new URLSearchParams(url.split('?')[1]);
      const offset = p.get('offset');
      offsets.push(offset);
      if (offset === '90') return Promise.resolve({ items: [], total: 5 });
      return Promise.resolve({ items: [{ artwork_id: 5 }], total: 5 });
    } });
  await h.instance.loadLibrary({ page: 10 });
  assert.deepStrictEqual(offsets, ['90', '0']);
  assert.strictEqual(h.result._lastItems.length, 1);
  assert.strictEqual(h.result._lastItems[0].artwork_id, 5);
  assert.deepStrictEqual(structuredClone(h.instance.getPageInfo()), { page: 1, pages: 1, total: 5, counts: { artworks: 5, images: 0 } });
});

test('13 空库 total 0 只请求一次页码为 1', async () => {
  const h = createHarness({ pageSize: 10,
    apiResponse: () => Promise.resolve({ items: [], total: 0 }) });
  await h.instance.loadLibrary({ page: 3 });
  assert.strictEqual(h.calls.length, 1);
  // 发出第 3 页请求后才知道已经清空，无需再请求第一页。
  assert.strictEqual(h.params().get('offset'), '20');
  assert.strictEqual(h.params().has('page'), false);
  assert.match(h.topInner.innerHTML, /max="1" value="1"/);
  assert.match(h.bottom.innerHTML, /max="1" value="1"/);
  assert.deepStrictEqual(structuredClone(h.instance.getPageInfo()), { page: 1, pages: 1, total: 0, counts: { artworks: 0, images: 0 } });
});

test('13b 回退补查请求迟到不覆盖新条件结果', async () => {
  const pending = [];
  const h = createHarness({ pageSize: 10,
    apiResponse: (url) => new Promise((res) => pending.push({ url, res })) });
  const fallbackTrigger = h.instance.loadLibrary({ page: 10 });
  assert.strictEqual(pending.length, 1);
  pending[0].res({ items: [], total: 5 });
  await new Promise(r => setImmediate(r));
  assert.strictEqual(pending.length, 2);
  assert.strictEqual(new URLSearchParams(pending[1].url.split('?')[1]).get('offset'), '0');
  h.searchInput.value = 'new';
  const fresh = h.instance.loadLibrary({ page: 1 });
  assert.strictEqual(pending.length, 3);
  assert.strictEqual(h.params().get('q'), 'new');
  pending[2].res({ items: [{ artwork_id: 9 }], total: 21 });
  await fresh;
  pending[1].res({ items: [{ artwork_id: 5 }], total: 5 });
  await fallbackTrigger;
  assert.deepStrictEqual(h.result._lastItems.map(i => i.artwork_id), [9]);
  assert.deepStrictEqual(structuredClone(h.instance.getPageInfo()), { page: 1, pages: 3, total: 21, counts: { artworks: 21, images: 0 } });
});

test('14 主列表请求竞态: 旧响应不覆盖新结果', async () => {
  const r = [];
  const h = createHarness({ apiResponse: () => new Promise((res) => r.push(res)) });
  const p1 = h.instance.loadLibrary({});
  const p2 = h.instance.loadLibrary({});
  r[1]({ items: [{ artwork_id: 2 }], total: 1 });
  await p2;
  r[0]({ items: [{ artwork_id: 1 }], total: 99 });
  await p1;
  assert.deepStrictEqual(h.result._lastItems.map(i => i.artwork_id), [2]);
  assert.strictEqual(h.instance.getPageInfo().total, 1);
});

process.exitCode = 1;
(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('PASS', t.name); }
    catch (e) { failed++; console.error('FAIL', t.name, e && e.message); }
  }
  if (failed) { console.error('FAILURES', failed); process.exitCode = 1; }
  else { console.log('NODE OK'); process.exitCode = 0; }
})();
