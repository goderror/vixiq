// 以真实工厂和内存响应模拟设置页，不访问系统配置、账号和磁盘目录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const noop = () => {};
const nodes = new Map();
function $(name) {
  if (!nodes.has(name)) {
    const handlers = {}, classes = new Set();
    nodes.set(name, {
      handlers, style: {}, dataset: {}, value: '', textContent: '', querySelectorAll: () => [],
      classList: {
        add: k => classes.add(k), remove: k => classes.delete(k),
        toggle: (k, on) => on ? classes.add(k) : classes.delete(k),
        contains: k => classes.has(k),
      },
      addEventListener(k, fn) {
        (handlers[k] ||= []).push(fn);
      },
      async click(target = this) {
        assert.equal(handlers.click.length, 1, name + ' 重复绑定');
        return handlers.click[0]({ target });
      },
    });
  }
  return nodes.get(name);
}
const window = { dispatchEvent: noop };
const document = { body: $('body') };
const context = vm.createContext({
  window, document, CustomEvent: class {}, sessionStorage: { getItem: noop },
  setTimeout, clearTimeout,
});
for (const file of ['system-settings', 'storage-paths', 'onboarding', 'temp-cleanup', 'remote-access', 'ai-settings']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web/static/settings/' + file + '.js'), 'utf8'), context);
}
const requests = [], messages = [];
let secure = true, redraws = 0, resume = 0;
const routes = new Map();
const api = async (url, opts) => {
  const key = (opts?.method || 'GET') + ' ' + url;
  requests.push(key);
  if (!routes.has(key)) throw new Error('未定义请求 ' + key);
  return routes.get(key);
};
const common = { $, $$: () => [], api, esc: String, toast: m => messages.push(m) };
const settings = window.VixiqSystemSettings.create({
  ...common, getSafemode: () => secure, setSafemode: v => { secure = v; },
  refreshAllThumbViews: () => redraws++,
});
const storage = window.VixiqStoragePaths.create({ ...common, loadTempCleanTask: () => resume++ });
const temp = window.VixiqTempCleanup.create({ ...common, readPaths: storage.readPaths });
const onboarding = window.VixiqOnboarding.create({
  ...common, ...storage, ...settings, refreshAuth: async () => ({}), switchTab: noop,
});
const remote = window.VixiqRemoteAccess.create(common);
const ai = window.VixiqAiSettings.create(common);
for (const module of [settings, storage, temp, onboarding, remote, ai]) {
  module.bind();
  module.bind();
}
async function testSafety() {
  let release;
  routes.set('GET /api/safemode', new Promise(resolve => { release = resolve; }));
  const stale = settings.loadSafemode();
  routes.set('GET /api/safemode', { enabled: false });
  await settings.loadSafemode();
  release({ enabled: true });
  await stale;
  assert.equal(secure, false);
  routes.set('GET /api/safemode', { error: '模拟读取异常' });
  await settings.loadSafemode();
  assert.equal(secure, true);
  assert.equal(redraws, 2);
  routes.set('POST /api/safemode', { ok: false, error: '拒绝保存' });
  await $('#safemode-toggle').click();
  assert.match(messages.at(-1), /拒绝保存/);
  assert.equal(secure, true);
}
async function testPaths() {
  let release;
  const before = { effective: { data_root: 'mock' }, saved: { img_subdir: 'before' } };
  const after = { ...before, ok: true, saved: { img_subdir: 'after' } };
  routes.set('GET /api/paths', new Promise(resolve => { release = resolve; }));
  const stale = storage.loadPaths();
  assert.equal(resume, 1);
  routes.set('POST /api/paths/pick', after);
  await $('#path-img-pick').click();
  release(before);
  await stale;
  assert.equal($('#path-img-input').value, 'after');
  routes.set('POST /api/paths/pick', { ...after, cancelled: true });
  await $('#path-img-pick').click();
  assert.equal($('#path-img-input').value, 'after');
  routes.set('POST /api/paths', { ok: false, error: '禁止变更' });
  await $('#path-img-clear').click();
  assert.match(messages.at(-1), /禁止变更/);
  assert.equal($('#path-img-input').value, 'after');
  routes.set('GET /api/paths', after);
  routes.set('POST /api/wallpaper/dir/pick', { ok: false, error: '选择失败' });
  await $('#wall-dir-pick').click();
  assert.match(messages.at(-1), /选择失败/);
}
async function testGuide() {
  routes.set('GET /api/onboarding', { needed: true });
  routes.set('GET /api/launcher', { tray_enabled: true });
  routes.set('GET /api/env', {});
  await onboarding.checkFirstRun();
  const open = () => document.body.classList.contains('ob-open');
  assert.ok(open());
  const next = $('#ob-next');
  await next.click();
  await next.click();
  routes.set('POST /api/launcher', { ok: false, error: '启动设置保存失败' });
  const complete = 'POST /api/onboarding/complete';
  await next.click();
  assert.ok(open());
  assert.match(messages.at(-1), /启动设置保存失败/);
  assert.ok(!requests.includes(complete));
  routes.set('POST /api/launcher', { ok: true });
  routes.set(complete, { ok: false, error: '写入失败' });
  await next.click();
  assert.ok(open());
  assert.equal(next.disabled, false);
  assert.match(messages.at(-1), /写入失败/);
  routes.set(complete, { ok: true });
  await Promise.all([next.click(), next.click()]);
  assert.ok(!open());
  await $('#open-onboarding').click();
  assert.ok(open());
  await $('#ob-skip').click();
  assert.ok(!open());
  assert.equal(requests.filter(r => r === complete).length, 2);
  assert.equal(requests.filter(r => r === 'POST /api/launcher').length, 2, '引导完成标记失败后不应重复保存已成功的启动选项');
}
async function testLauncher() {
  // 隔离启动设置与引导页的按钮、请求记录、模拟响应。
  const requests = [], sentLauncher = [], routes = new Map();
  const find = name => $('launcher-test ' + name);
  const settings = window.VixiqSystemSettings.create({
    ...common, $: find,
    api: async (url, opts) => {
      const key = (opts?.method || 'GET') + ' ' + url;
      requests.push(key);
      if (key === 'POST /api/launcher') sentLauncher.push(JSON.parse(opts.body));
      return routes.get(key);
    },
  });
  settings.bind();
  const switches = find('#launcher-switches');
  const tray = find('#launcher-switches button[data-k="tray_enabled"]');
  const auto = find('#launcher-switches button[data-k="auto_open_browser"]');
  tray.dataset.k = 'tray_enabled';
  auto.dataset.k = 'auto_open_browser';
  switches.querySelectorAll = () => [tray, auto];
  const click = button => switches.click({ closest: sel => sel === 'button[data-k]' ? button : null });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const defer = method => {
    let release;
    routes.set(method + ' /api/launcher', new Promise(resolve => { release = resolve; }));
    return release;
  };

  // 首次读完前连点，只能在读到真实状态后取反并写入一次。
  routes.set('POST /api/launcher', { ok: true });
  const loaded = defer('GET');
  const slow = settings.loadLauncher();
  await click(tray);
  await click(tray);
  assert.equal(tray.disabled, true);
  assert.equal(sentLauncher.length, 0);
  loaded({ tray_enabled: true, auto_open_browser: true });
  await slow;
  await tick();
  assert.deepEqual(sentLauncher, [{ tray_enabled: false }]);
  assert.equal(tray.disabled, false);
  assert.ok(!tray.classList.contains('accent'));
  assert.ok(auto.classList.contains('accent'));

  // 引导页局部保存先返回。保留保存的键，同时接受 GET 带回的其余字段。
  const reload = defer('GET');
  const pending = settings.loadLauncher();
  await settings.saveLauncher({ tray_enabled: true });
  reload({ tray_enabled: false, auto_open_browser: false });
  const snapshot = await pending;
  assert.equal(snapshot.tray_enabled, true);
  assert.ok(tray.classList.contains('accent'));
  assert.ok(!auto.classList.contains('accent'));

  // 先发的 GET 或 POST 迟到也不能覆盖更新的显示。
  const releaseOld = defer('GET');
  const first = settings.loadLauncher();
  routes.set('GET /api/launcher', { tray_enabled: false, auto_open_browser: true });
  await settings.loadLauncher();
  releaseOld({ tray_enabled: true, auto_open_browser: false });
  await first;
  assert.ok(auto.classList.contains('accent'));
  const saved = defer('POST');
  const older = settings.saveLauncher({ tray_enabled: true });
  routes.set('POST /api/launcher', { ok: true });
  await settings.saveLauncher({ tray_enabled: false });
  saved({ ok: true });
  await older;
  assert.ok(!tray.classList.contains('accent'));
  assert.ok(auto.classList.contains('accent'));

  // 读失败不按旧值写入，也不能自动重复请求；下次点击主动重读后再保存。
  const fail = defer('GET');
  const waiting = settings.loadLauncher();
  const beforeFail = requests.length;
  await click(tray);
  fail({ error: 'offline' });
  await waiting;
  await tick();
  assert.equal(requests.length, beforeFail);
  assert.equal(tray.disabled, false);
  assert.ok(auto.classList.contains('accent'));
  routes.set('GET /api/launcher', { tray_enabled: true, auto_open_browser: true });
  await click(tray);
  await tick();
  assert.deepEqual(requests.slice(beforeFail), ['GET /api/launcher', 'POST /api/launcher']);
  assert.deepEqual(sentLauncher.at(-1), { tray_enabled: false });
}
async function testRemoteAndAi() {
  // 本地桩只检查页面状态和请求次数，不记录表单内容。
  const pin = $('#tunnel-pin'), save = $('#tunnel-pin-save');
  let release;
  routes.set('POST /api/tunnel', new Promise(resolve => { release = resolve; }));
  pin.value = '1234';
  const before = requests.length;
  const pending = save.click();
  assert.equal(save.disabled, true);
  await save.click();
  assert.equal(requests.length, before + 1);
  pin.value = '5678';
  release({ ok: true, pin_set: true });
  await pending;
  assert.equal(pin.value, '5678');
  assert.equal(save.disabled, false);
  routes.set('POST /api/tunnel', { ok: false, error: '模拟失败' });
  await save.click();
  assert.equal(pin.value, '5678');
  assert.equal(save.disabled, false);
  routes.set('GET /api/ai', { model: 'demo', has_key: true, key_tail: 'demo' });
  $('#ai-key').value = 'test-only';
  await ai.loadAiText();
  assert.equal($('#ai-key').value, '');
  assert.equal($('#ai-model').value, 'demo');
  assert.match($('#ai-key').placeholder, /demo/);
}
(async () => {
  await testSafety();
  await testLauncher();
  await testPaths();
  await testGuide();
  await testRemoteAndAi();
  console.log('NODE OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
