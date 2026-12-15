// 执行真实前端函数，使用小型 DOM/下载替身，验证跨页选择与两个下载入口。
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
const staticDir = path.join(__dirname, '../../web/static');
const elements = new Map();
function element(key) {
  if (!elements.has(key)) elements.set(key, { textContent: '', innerHTML: '', disabled: false, hidden: true,
    _lastItems: [], setAttribute() {}, focus() {}, querySelectorAll() { return []; }, classList: { toggle() {} } });
  return elements.get(key);
}
const calls = [], notices = [];
const checkboxes = [];
const context = vm.createContext({ console, $, $$: sel => sel === '#lib-result input[data-key]' ? checkboxes : [], window: {}, clearTimeout, setTimeout,
  document: { querySelector: () => null },
  esc: s => String(s || '').replaceAll('<', '&lt;'), fmtSize: n => String(n || 0),
  sourceLabel: s => s, toast: msg => notices.push(msg),
  autoStartDownload: async () => calls.push({ start: true }), setLastAction() {},
  // 共用进度入口替身: 直接执行请求并走业务完成回调 (本用例只验批量下载/修护入口)
  runWithProgress: async (o) => {
    let result;
    try {
      result = o.request && o.request.run ? await o.request.run() : undefined;
      if (o.request && o.request.validate) {
        const bad = o.request.validate(result);
        if (bad) throw new Error(bad);
      }
      if (o.onDone) await o.onDone(result);
      return { result };
    } catch (e) {
      if (o.onError) o.onError(e);
      return { error: e };
    }
  },
  api: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return { status: 'ok', added: 1 }; },
  confirm: () => true,
});
function $(key) { return element(key); }
function loadFactory(file, name, args) {
  const src = fs.readFileSync(path.join(staticDir, file), 'utf8');
  assert.ok(src.includes(name), `缺少工厂: ${name}`);
  vm.runInContext(src, context);
  vm.runInContext(`const ${name} = window.Vixiq${name}.create({${args}});`, context);
}
// 加载真实工厂 download-status.js (替代 app.js 切片)
loadFactory('download/download-status.js', 'DownloadStatus', 'esc, api');
vm.runInContext('const { canRedownload } = DownloadStatus;', context);
assert.equal(typeof context.window.VixiqDownloadStatus.create, 'function');
const selSource = fs.readFileSync(path.join(staticDir, 'library/library-selection.js'), 'utf8');
vm.runInContext(selSource, context);
vm.runInContext(`let libDataView="artwork";
const librarySelection=window.VixiqLibrarySelection.create({$, $$, esc, fmtSize, sourceLabel, canRedownload, getDataView:()=>libDataView});
const {libSelectionContext,libSelectedDownloads,syncLibSelUI}=librarySelection;
function choose(key){librarySelection.libToggleSel({dataset:{key},checked:true});}`, context);
// 加载真实工厂 shopping-cart.js
loadFactory('download/shopping-cart.js', 'ShoppingCart',
  '$, api, apiErr:r=>r?.error||\'\', toast, runWithProgress, librarySelection, libSelectionContext, canRedownload, syncLibSelUI, setLastAction, autoStartDownload');
vm.runInContext('window.libBatchAddCart = ShoppingCart.libBatchAddCart;', context);
assert.equal(typeof vm.runInContext('window.libBatchAddCart', context), 'function');
vm.runInContext(fs.readFileSync(path.join(staticDir, 'library/library-repair.js'), 'utf8'), context);
vm.runInContext(`const repair=window.VixiqLibraryRepair.create({
  $, toast, runWithProgress, api, apiErr:r=>r?.error||'', refreshCart:()=>{}, setLastAction,
  libSelectedDownloads, librarySelection, syncLibSelUI, closeLibRedownload:()=>{},getCheckItems:()=>[],
});`, context);
const run = script => vm.runInContext(script, context);
const work = (id, source, n) => ({ _key: id, artwork_id: id, source, title: id, page_count: 99,
  pages: Array.from({ length: n }, (_, i) => ({ page_num: i, local_path: `${id}_p${i}.png` })) });
(async () => {
  const a = work('700001', 'pixiv', 3), b = work('ext_1', 'other', 2);
  element('#lib-result')._lastItems = [a];
  run("choose('700001'); syncLibSelUI();");
  assert.equal(element('#lib-total').textContent, '已选 1 个作品 · 3 张图片');
  element('#lib-result')._lastItems = [b];
  run("choose('ext_1'); syncLibSelUI();");
  assert.equal(element('#lib-total').textContent, '已选 2 个作品 · 5 张图片');
  assert.equal(element('#lib-redownload-btn').disabled, false);
  assert.equal(element('#lib-batch-merge').disabled, true);
  await run('window.libBatchAddCart()');
  assert.equal(calls[0].url, '/api/cart/batch-add');
  assert.deepEqual(calls[0].body.items.map(x => x.artwork_id), ['700001']);
  assert.equal(calls.filter(x => x.start).length, 1);
  assert.ok(notices.some(s => s.includes('非 pixiv 来源')));
  assert.equal(element('#lib-total').textContent, '已选 0 个作品 · 0 张图片');

  element('#lib-result')._lastItems = [b];
  run("choose('ext_1'); syncLibSelUI();");
  assert.equal(element('#lib-redownload-btn').disabled, true);
  const before = calls.length;
  await run('window.libBatchAddCart()');
  assert.equal(calls.length, before);

  element('#lib-result')._lastItems = [a, { ...work('700002', 'danbooru', 1) }];
  run("librarySelection.clear(); choose('700001'); choose('700002'); syncLibSelUI();");
  await run('repair.libBatchRepair()');
  assert.equal(calls.at(-1).url, '/api/cart/repair');
  assert.deepEqual(Array.from(calls.at(-1).body.ids), ['700001']);
  assert.deepEqual(Array.from(run('librarySelection.keys()')), ['700002']);

  element('#lib-result')._lastItems = [0, 1].map(page_num => ({ ...a, _key: `700001|${page_num}`, page_num }));
  run("libDataView='image'; librarySelection.clear(); choose('700001|0');choose('700001|1');syncLibSelUI();");
  assert.equal(element('#lib-total').textContent, '已选 1 个作品 · 2 张图片');
  assert.equal(element('#lib-batch-merge').disabled, false);
  // 分页: 走真实工厂 library-catalog.js 与模拟 api
  const catSource = fs.readFileSync(path.join(staticDir, 'library/library-catalog.js'), 'utf8');
  const catWin = {};
  vm.runInNewContext(catSource, { window: catWin, document: {}, console, URLSearchParams });
  const top = { addEventListener() {} }, bottom = { addEventListener() {} };
  const nodes = {
    '#lib-pager-top': top, '#lib-pager-bottom': bottom,
    '#lib-search-input': { value: '' }, '#lib-result': { querySelector: () => null },
  };
  let payload = { total: 70, counts: { artworks: 70, images: 210 }, items: [a] };
  const cat = catWin.VixiqLibraryCatalog.create({
    $: sel => nodes[sel] || null,
    api: async () => payload,
    getState: () => ({ libView: 'grid', libDataView: 'artwork', libFilters: {} }),
    renderWorksGrid: () => 'grid', decorateCartButtons() {}, syncLibSelUI() {},
  });
  await cat.loadLibrary();
  assert.equal(nodes['#lib-result'].innerHTML, 'grid');
  assert.ok(top.innerHTML.includes('共 70 个作品 · 210 张图片'));
  assert.ok(top.innerHTML.includes('value="1"'));
  assert.equal(top.innerHTML, bottom.innerHTML);
  assert.equal(cat.getPageInfo().pages, 2);
  payload = { total: 0, counts: { artworks: 0, images: 0 }, items: [] };
  await cat.loadLibrary();
  assert.ok(top.innerHTML.includes('共 0 个作品 · 0 张图片'));
  assert.equal(top.innerHTML, bottom.innerHTML);
  // Shift 范围选择: 走真实 librarySelection.libToggleSel
  element('#lib-result')._lastItems = [1, 2, 3, 4, 5].map(n => work(`70000${n}`, 'pixiv', 1));
  const selKeys = () => Array.from(run('librarySelection.keys()')).sort();
  run("libDataView='artwork'; librarySelection.clear();");
  run("choose('700004'); librarySelection.libToggleSel({dataset:{key:'700002'},checked:true},{shiftKey:true});");
  assert.deepEqual(selKeys(), ['700002', '700003', '700004']);
  run("librarySelection.clear();");
  run("choose('700001'); librarySelection.libToggleSel({dataset:{key:'700003'},checked:true},{shiftKey:true});");
  assert.deepEqual(selKeys(), ['700001', '700002', '700003']);
  const keysArr = run('librarySelection.keys()');
  keysArr.length = 0;
  assert.equal(run('librarySelection.size'), 3);
  assert.equal(selKeys().length, 3);
  run("librarySelection.clear();");
  run("librarySelection.libToggleSel({dataset:{key:'700005'},checked:true},{shiftKey:true});");
  assert.deepEqual(selKeys(), ['700005']);

  // DOM 复用: 选择变化后复用的复选框 checked 须与 selection 同步
  const pageA = { dataset: { key: '700001' }, checked: true };
  const pageB = { dataset: { key: 'ext_1' }, checked: true };
  checkboxes.length = 0;
  checkboxes.push(pageA, pageB);
  element('#lib-result')._lastItems = [a, b];
  run("libDataView='artwork';librarySelection.clear(); choose('700001'); choose('ext_1'); librarySelection.remove('700001'); syncLibSelUI();");
  assert.equal(pageA.checked, false);
  assert.equal(pageB.checked, true);
  console.log('PASS: 跨页选择、作品/图片计数、Pixiv 过滤、补完/修复入口、清空与分页统计。');
  console.log('NODE OK');
})().catch(err => { console.error(err); process.exitCode = 1; });
