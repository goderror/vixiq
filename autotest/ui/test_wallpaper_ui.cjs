// 真工厂配合内存请求和手动时钟。禁止接触系统壁纸、回收站和真实图片。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const noop = () => {};
const nodes = new Map(), intervals = new Set(), timers = [];
function $(id) {
  if (!nodes.has(id)) {
    const handlers = {}, classes = new Set();
    nodes.set(id, {
      handlers, style: {}, dataset: {}, textContent: '', value: '',
      clientWidth: 800, clientHeight: 600, querySelectorAll: () => [],
      setAttribute: noop, removeAttribute: noop, focus: noop,
      classList: {
        contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k),
        toggle: (k, on) => on ? classes.add(k) : classes.delete(k),
      },
      addEventListener(type, fn) {
        assert.ok(!handlers[type], '重复绑定 ' + id + type);
        handlers[type] = fn;
      },
    });
  }
  return nodes.get(id);
}
const window = { setTimeout(fn) { timers.push(fn); return fn; } };
const document = $('document');
document.getElementById = id => $('#' + id);
const context = vm.createContext({
  window, document, localStorage: { getItem: noop, removeItem: noop, setItem: noop },
  setTimeout: window.setTimeout, clearTimeout: noop,
  setInterval(fn) { intervals.add(fn); return fn; }, clearInterval: fn => intervals.delete(fn),
});
for (const file of ['desktop', 'crop', 'manager', 'scan', 'duplicates', 'library']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web/static/wallpaper/wallpaper-' + file + '.js'), 'utf8'), context);
}
const waiting = [];
function api(url, options) {
  return new Promise((resolve, reject) => waiting.push({ url, options, resolve, reject }));
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const common = {
  $, $$: () => [], api, esc: String, fmtSize: String, toast: noop, isTabActive: () => false,
  opFetchJson: api, opProgressHtml: () => '', opProgressPaint: noop, opRevealProgressIn: noop,
  getSafemode: () => true, safeThumb: (url, info) => info.is_r18 === 0 ? url : 'MASK',
};
function bind(module) { module.bind(); module.bind(); return module; }
async function desktopTest() {
  const desktop = bind(window.VixiqWallpaperDesktop.create(common));
  const old = desktop.wallRefresh(), fresh = desktop.wallRefresh();
  waiting.pop().resolve({ active: true, file: { path: 'test', name: 'new.png', thumb: 'test', in_library: true } });
  await fresh;
  waiting.shift().resolve({ active: false });
  await old;
  assert.ok(desktop.hasData());
  assert.equal($('#wall-name').textContent, 'new.png');
  assert.match($('#wall-body').innerHTML, /src="MASK"/);
  assert.doesNotMatch($('#wall-body').innerHTML, /data-wall-action="recycle"/);
}
async function cropTest() {
  const crop = bind(window.VixiqWallpaperCrop.create(common));
  const img = $('#crop-img');
  const click = action => document.handlers.click({ target: { closest: () => ({ dataset: { cropAction: action } }) } });
  crop.openWallCrop('1', 0, '/api/test?one');
  const previous = img.onload;
  crop.openWallCrop('2', 3, '/api/test?two');
  assert.match(img.src, /wp=1/);
  previous();
  await click('apply');
  assert.equal(waiting.length, 2);
  for (const fn of timers.splice(0)) fn();
  assert.equal(waiting.length, 3);
  assert.match(waiting.at(-1).url, /artwork_id=2&page_num=3&deep=1/);
  for (const req of waiting.splice(0)) req.resolve({ existing: [] });
  img.onload();
  const request = click('apply');
  await click('apply');
  assert.equal(waiting.length, 1);
  const submit = waiting.shift();
  assert.equal(submit.url, '/api/wallpaper/apply');
  assert.deepEqual(JSON.parse(submit.options.body), { artwork_id: '2', page_num: 3, force: true });
  submit.resolve({ status: 'ok' });
  await request;
  assert.ok($('#wall-crop').classList.contains('hidden'));
}
async function managerTest() {
  const state = { WFA: { loading: 0 }, WF_SEL: new Set(['live', 'gone']), WF_LIB_SEL: new Set(['stale']) };
  let latest;
  const manager = window.VixiqWallpaperManager.create({
    ...common, getState: () => state, setData: data => { latest = data; },
    wallLibraryEntries: () => [], wallFilesPaint: noop, safemodeSettlePending: noop,
  });
  const older = manager.wallFilesLoad(), newer = manager.wallFilesLoad();
  const requests = waiting.splice(0);
  requests[2].resolve({ ok: true, items: [{ name: 'live' }] });
  requests[3].resolve({ ok: true, items: [] });
  await newer;
  requests[0].resolve({ ok: true, items: [] });
  requests[1].resolve({ ok: true, items: [] });
  await older;
  assert.equal(latest.items[0].name, 'live');
  assert.deepEqual([...state.WF_SEL], ['live']);
  assert.equal(state.WF_LIB_SEL.size, 0);
}
async function scanTest() {
  let expanded = 0;
  const scan = bind(window.VixiqWallpaperScan.create({ ...common, managementMenuExpand: () => { expanded += 1; } }));
  const resume = scan.wallScanResume();
  const old = waiting.shift();
  const start = $('#wf-scan-deep-btn').handlers.click();
  await $('#wf-scan-btn').handlers.click();
  assert.equal(waiting.length, 1);
  const post = waiting.shift();
  assert.deepEqual(JSON.parse(post.options.body), { deep: true });
  post.resolve({ ok: true });
  await start;
  old.resolve({ status: 'idle' });
  await resume;
  assert.equal(scan.WF_SCAN.status, 'scanning');
  assert.equal(intervals.size, 1);
  await [...intervals][0]();
  assert.equal(waiting.length, 1);
  waiting.shift().resolve({ status: 'idle' });
  await flush();
  assert.equal(intervals.size, 0);
  assert.equal($('#wf-scan-btn').disabled, false);
  // 注入回调可由 show 分支触发，且不依赖 window 全局
  assert.ok(!window.managementMenuExpand);
  $('#wf-scan-area').scrollIntoView = noop;
  $('#tab-wallpapers').handlers.click({ target: { closest: () => ({ dataset: { scanAction: 'show' } }) } });
  assert.equal(expanded, 1);
}
(async () => {
  await desktopTest();
  await cropTest();
  await managerTest();
  await scanTest();
  bind(window.VixiqWallpaperDuplicates.create(common));
  bind(window.VixiqWallpaperLibrary.create(common));
  assert.equal(waiting.length, 0);
  console.log('NODE OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
