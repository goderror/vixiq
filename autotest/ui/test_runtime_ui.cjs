// 真实模块与手动时钟。所有请求、退出和 Service Worker 注册均为内存桩。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const noop = () => {};
const calls = [], nodes = new Map(), timers = new Set(), beacons = [];
function element() {
  const handlers = {};
  return {
    handlers, dataset: {}, style: {}, innerHTML: '',
    addEventListener(k, fn) {
      assert.ok(!handlers[k], '重复监听 ' + k);
      handlers[k] = fn;
    },
  };
}
function $(selector) {
  if (!nodes.has(selector)) nodes.set(selector, element());
  return nodes.get(selector);
}
const window = { ...element(), isSecureContext: true };
const document = {
  ...element(), title: 'Vixiq', hidden: false,
  querySelector: () => ({ src: '/static/app.js?v=demo-42' }),
  getElementById: () => null,
};
let registrations = 0;
const navigator = {
  sendBeacon: url => beacons.push(url),
  serviceWorker: { register: async (url, opts) => {
    assert.equal(url, '/sw.js');
    assert.equal(opts.scope, '/');
    registrations++;
  } },
};
const context = vm.createContext({
  window, document, navigator, location: { hash: '#settings' },
  setInterval(fn) { timers.add(fn); return fn; }, clearInterval: fn => timers.delete(fn),
  setTimeout, clearTimeout,
});
for (const f of ['app-lifecycle', 'activity-log', 'offline-cache', 'runtime-diagnostics', 'app-events']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web/static/system/' + f + '.js'), 'utf8'), context);
}
async function testLife() {
  const pings = [];
  let starts = 0, stops = 0;
  const life = window.VixiqAppLifecycle.create({
    $, switchTab: tab => calls.push(tab), flush: noop, stopBlink: noop,
    eventUpdates: { start: () => starts++, stop: () => stops++ },
    opFetchJson: url => new Promise(resolve => {
      assert.equal(url, '/api/heartbeat');
      pings.push(resolve);
    }),
  });
  life.bind(); life.bind(); life.start();
  assert.deepEqual(calls, ['settings']);
  window.handlers.pageshow();
  assert.equal(starts, 1);
  assert.equal(timers.size, 1);
  assert.equal(pings.length, 1);
  window.handlers.pagehide();
  window.handlers.pagehide();
  assert.equal(stops, 1);
  assert.deepEqual(beacons, ['/api/bye']);
  assert.equal(timers.size, 0);
  window.handlers.pageshow({ persisted: true });
  assert.equal(pings.length, 2);
  pings[0]();
  await Promise.resolve();
  window.handlers.focus();
  assert.equal(pings.length, 2, '旧心跳不能解除新心跳的并发保护');
  assert.equal(starts, 2);
  assert.equal(timers.size, 1);
  pings[1]();
  window.handlers.pagehide();
}
async function testLogs() {
  let modal = 0, finish;
  const batch = [];
  const log = window.VixiqActivityLog.create({
    $, esc: String, opModalSeq: () => modal, opModalSame: seq => modal === seq,
    openLibModal: () => modal++,
    api: async (url, opts) => {
      if (url.startsWith('/api/activity/tail')) return new Promise(resolve => { finish = resolve; });
      assert.equal(url, '/api/activity');
      assert.equal(opts.keepalive, true);
      batch.push(...JSON.parse(opts.body).events);
    },
  });
  log.bind();
  const request = $('#activity-long').handlers.click();
  const body = $('#lib-modal-body');
  modal++;
  body.innerHTML = '新弹窗';
  finish({ day: 'today', lines: ['旧记录'] });
  await request;
  assert.equal(body.innerHTML, '新弹窗');
  const target = { id: 'query', type: 'text', value: '测试', tagName: 'INPUT' };
  document.handlers.input({ target });
  log.flush();
  window.handlers.beforeunload();
  assert.equal(batch.length, 1);
  assert.equal(batch[0].f.value, '测试');
  const sensitive = {
    id: 'ai-key', type: 'text', tagName: 'INPUT',
    get value() { throw new Error('不得读取敏感控件值'); },
  };
  document.handlers.input({ target: sensitive });
  document.handlers.change({ target: sensitive });
  // 排队后变为密码框也不能上报。
  document.handlers.input({ target });
  target.type = 'password';
  log.flush();
  assert.equal(batch.length, 1);
}
async function testDiagnostics() {
  const offline = window.VixiqOfflineCache.create({});
  offline.initPwa(); offline.initPwa();
  assert.equal(registrations, 1);
  let version = 'demo-42';
  const diag = window.VixiqRuntimeDiagnostics.create({
    $, esc: String, offlineStatus: offline.offlineStatus,
    opFetchJson: async url => {
      if (!version) throw new Error('offline');
      if (url === '/api/health') return { ok: true };
      if (url === '/api/diag/liveness') return { clients: 2, hb_ago: 0 };
      return { status: 'ok', frontend: version, python: 'test', built_at: 'demo' };
    },
  });
  diag.bind(); diag.bind();
  const btn = $('#runtime-check'), report = $('#runtime-status');
  await btn.handlers.click();
  assert.match(report.textContent, /页面版本一致/);
  assert.match(report.textContent, /事件连接 2/);
  assert.match(report.textContent, /上次心跳 0 秒前/);
  version = 'demo-43';
  await btn.handlers.click();
  assert.match(report.textContent, /请刷新页面/);
  version = '';
  await btn.handlers.click();
  assert.match(report.textContent, /无法确认服务状态/);
  assert.equal(btn.disabled, false);
}
function testEvents() {
  const updates = [];
  const events = window.VixiqAppEvents.create({
    appendLog: (level, msg) => updates.push([level, msg]),
    updateItemProgress: id => updates.push(id), updateOverallProgress: n => updates.push(n),
    onDirty: data => updates.push(data.type),
  });
  events.handleEvent({ type: 'dirty' });
  events.handleEvent({ type: 'item_progress', item_id: 'one' });
  events.handleEvent({ type: 'cart_progress', cur: 3 });
  events.handleEvent({ type: 'log', msg: 'demo' });
  assert.deepEqual(updates, ['dirty', 'one', 3, ['info', 'demo']]);
  document.hidden = true;
  events.handleEvent({ type: 'app_focus' });
  [...timers][0]();
  events.handleEvent({ type: 'app_focus' });
  assert.equal(timers.size, 1);
  events.stopBlink();
  assert.equal(document.title, 'Vixiq');
}
(async () => {
  await testLife();
  await testLogs();
  await testDiagnostics();
  testEvents();
  console.log('NODE OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
