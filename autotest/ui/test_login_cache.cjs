// 真实前端工厂配合模拟账号和手动时钟。无网络、文件改动或真实登录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const noop = () => {};
const nodes = new Map();
function $(id) {
  if (!nodes.has(id)) {
    const handlers = {}, classes = new Set();
    nodes.set(id, {
      handlers, dataset: {}, style: {}, disabled: false,
      classList: {
        add: k => classes.add(k), remove: k => classes.delete(k),
        contains: k => classes.has(k), toggle: (k, on) => on ? classes.add(k) : classes.delete(k),
      },
      addEventListener(name, fn) {
        assert.ok(!handlers[name], '重复绑定 ' + id + name);
        handlers[name] = fn;
      },
    });
  }
  return nodes.get(id);
}
const timers = new Set(), intervals = new Set();
const window = {};
const context = vm.createContext({
  window, document: $('document'), confirm: () => true,
  setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn),
  setInterval(fn) { intervals.add(fn); return fn; }, clearInterval: fn => intervals.delete(fn),
});
for (const name of ['pixiv-account', 'login-auth', 'thumb-cache']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web/static/settings/' + name + '.js'), 'utf8'), context);
}
const calls = [], messages = [], ids = [];
const api = (url, options) => new Promise((resolve, reject) => calls.push({ url, options, resolve, reject }));
const flush = () => new Promise(resolve => setImmediate(resolve));
function next(url) {
  const req = calls.shift();
  assert.equal(req?.url, '/api/' + url);
  return req;
}
function poll() {
  assert.equal(timers.size, 1);
  const fn = [...timers][0];
  timers.delete(fn);
  return fn();
}
const common = { $, api, esc: String, opFetchJson: api, toast: message => messages.push(message) };
const account = window.VixiqPixivAccount.create({
  ...common, switchTab: noop, authorsOnAccountChanged: id => ids.push(id),
  startLogin: () => login.startLogin(), doLogout: () => login.doLogout(),
});
const login = window.VixiqLoginAuth.create({ ...common, ...account, updateOnboarding: noop });
const cache = window.VixiqThumbCache.create({
  ...common, opProgressPaint: noop, opProgressHtml: () => '', opRevealProgressIn: noop,
});
for (const module of [account, login, cache]) { module.bind(); module.bind(); }
const actions = { logged_in: false, auto_bookmark: false, bookmark_private: true };
const user = name => ({ cookies_exist: true, account: { name, user_id: name } });
async function testAccount() {
  const older = account.refreshAuth(), newer = account.refreshAuth();
  const stale = next('auth/status');
  next('auth/status').resolve(user('new'));
  await newer;
  stale.resolve(user('old'));
  await older;
  assert.deepEqual(ids, ['new']);
  assert.equal($('#account-label').textContent, 'new');
  const read = account.loadPixivActions();
  next('pixiv-actions').resolve(actions);
  await read;
  const vis = $('#autobook-vis');
  vis.value = 'public';
  vis.handlers.change.call(vis);
  const save = next('pixiv-actions');
  assert.equal(JSON.parse(save.options.body).bookmark_private, false);
  save.resolve({ ok: false, error: '模拟保存失败' });
  await flush();
  assert.equal(vis.value, 'private');
  assert.equal(vis.disabled, false);
  assert.match(messages.at(-1), /模拟保存失败/);
}
async function testLogin() {
  const start = $('#ob-body').handlers.click({ target: { closest: () => true } });
  await login.startLogin();
  next('auth/login').resolve({ status: 'opening' });
  await start;
  const pending = poll();
  const old = next('auth/login-status');
  const cancel = $('#ac-cancel-login').handlers.click();
  next('auth/cancel-login').resolve({ status: 'ok' });
  await flush();
  next('auth/status').resolve({ cookies_exist: false });
  await cancel;
  next('pixiv-actions').resolve(actions);
  old.resolve({ state: 'success', account: { name: 'stale' } });
  await pending;
  assert.equal(timers.size, 0);
  assert.equal($('#ac-login').disabled, false);
  assert.equal($('#account-label').textContent, '未登录');
  assert.ok(!messages.some(m => m.includes('登录成功')));
  const again = login.startLogin();
  next('auth/login').resolve({ status: 'already_open' });
  await again;
  const success = poll();
  next('auth/login-status').resolve({ state: 'success', account: { name: 'test' } });
  await flush();
  next('auth/status').resolve(user('test'));
  await success;
  next('pixiv-actions').resolve({ ...actions, logged_in: true });
  assert.equal($('#account-label').textContent, 'test');
  assert.equal(timers.size, 0);
}
async function testCache() {
  const stale = cache.loadThumbsTask();
  const old = next('thumbs/task');
  const start = cache.startThumbsTask('warm');
  await cache.startThumbsTask('clear');
  const submit = next('thumbs/task');
  assert.equal(JSON.parse(submit.options.body).action, 'warm');
  const running = { task: { state: 'running', kind: 'warm', total: 3 } };
  submit.resolve({ status: 'ok', ...running });
  await start;
  const pollResult = next('thumbs/task');
  await [...intervals][0]();
  assert.equal(calls.length, 0);
  pollResult.resolve({ task: { state: 'done', kind: 'warm', result: { total: 3 } } });
  await flush();
  next('thumbs/stats').resolve({ count: 3, size_mb: 1 });
  old.resolve(running);
  await stale;
  assert.equal(intervals.size, 0);
  assert.equal($('#thumbs-clear-btn').disabled, false);
}
(async () => {
  await testAccount();
  await testLogin();
  await testCache();
  assert.equal(calls.length, 0);
  console.log('NODE OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
