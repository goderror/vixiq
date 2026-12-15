// 离线执行页面的事件监听和操作记录请求，所有网络响应均由测试提供（仅模拟数据）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
test('活动上报跳过密码和密钥控件，普通点击、输入与快捷键仍上报', () => {
  const handlers = {}, timers = new Set(), events = [];
  const addEventListener = (name, fn) => { handlers[name] = fn; };
  const src = require('node:fs').readFileSync(path.join(__dirname, '../../web/static/system/activity-log.js'), 'utf8');
  const page = {
    window: { addEventListener }, document: { addEventListener },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    api(url, opts) {
      events.push(...JSON.parse(opts.body).events);
      return Promise.resolve();
    },
  };
  vm.runInNewContext(src, page);
  const activity = page.window.VixiqActivityLog.create({ $: () => ({ addEventListener() {} }), api: page.api });
  activity.bind();
  activity.bind();
  function interact(id, type, value) {
    const target = { id, type, value, tagName: 'INPUT',
      closest(selector) { return selector.includes('input') ? this : null; } };
    for (const name of ['click', 'change', 'input', 'keydown']) {
      handlers[name]({ target, ctrlKey: true, key: 'v' });
    }
    // 触发文本输入的延时上报，关页时发送最后一批。
    for (const fn of timers) { timers.delete(fn); fn(); }
    handlers.beforeunload();
  }
  interact('tunnel-pin', 'password', '123456');
  interact('ai-key', 'password', 'sample-key');
  interact('other', 'password', 'private');
  interact('ai-key', 'text', 'visible-key');
  interact('tunnel-pin', 'text', '987654');
  assert.deepEqual(events, []);
  interact('search', 'text', '山水');
  assert.deepEqual(events.map(e => e.k).sort(), ['CHANGE', 'CLICK', 'INPUT', 'KEY']);
  assert.equal(events.find(e => e.k === 'INPUT').f.value, '山水');
});

test('操作记录读取或清理失败保留列表，清理成功才清屏', async () => {
  const box = {}, countEl = {}, messages = [];
  let data = { items: [{ kind: 'add', action: '导入图片' }], total: 1 };
  const window = {
    confirm: () => true, toast: (msg, type) => messages.push(type),
    $: id => id === '#op-list' ? box : id === '#op-cnt-all' ? countEl : null, $$: () => [],
    fetch: async () => ({ ok: data.status === 'ok' || !!data.items,
      status: data.need_pin ? 401 : data.status === 'error' ? 500 : 200, json: async () => data }),
  };
  window.window = window;
  const context = vm.createContext(window);
  for (const file of ['common/common-request.js', 'common/common-utils.js', 'system/operation-log.js']) {
    vm.runInContext(require('node:fs').readFileSync(path.join(__dirname, '../../web/static', file), 'utf8'), context, { filename: file });
  }
  const { api, apiErr } = window.VixiqRequest.create({ fetchImpl: window.fetch });
  Object.assign(window, { api, apiErr, esc: window.VixiqUtils.esc });
  const ops = window.VixiqOperationLog.create({ ...window, api, esc: window.esc });
  await ops.loadOperations();
  assert.match(box.innerHTML, /导入图片/);
  assert.equal(countEl.textContent, 1);
  for (data of [{ status: 'error', error: '文件占用' }, { ok: false, need_pin: true }]) {
    await ops.loadOperations();
    assert.match(box.innerHTML, /导入图片/);
    messages.length = 0;
    await ops.clearOperations();
    assert.match(box.innerHTML, /导入图片/);
    assert.equal(countEl.textContent, 1);
    assert.deepEqual(messages, ['err']);
  }
  data = { status: 'ok', cleared: 1 };
  await ops.clearOperations();
  assert.equal(messages.at(-1), 'ok');
  assert.equal(countEl.textContent, 0);
  assert.doesNotMatch(box.innerHTML, /导入图片/);
});

test('清空后延迟返回的加载请求不覆盖空列表', async () => {
  let resolveLoad;
  const box = {}, count = {}, messages = [];
  const window = {};
  vm.runInNewContext(require('node:fs').readFileSync(
    path.join(__dirname, '../../web/static/system/operation-log.js'), 'utf8'), { window, confirm: () => true });
  const ops = window.VixiqOperationLog.create({
    $: id => id === '#op-list' ? box : id === '#op-cnt-all' ? count : null,
    $$: () => [], esc: String, toast: (_, type) => messages.push(type),
    api: url => url.endsWith('/clear') ? { status: 'ok', cleared: 1 }
      : new Promise(resolve => { resolveLoad = resolve; }),
  });
  const loading = ops.loadOperations();
  await ops.clearOperations();
  assert.deepEqual(messages, ['ok']);
  resolveLoad({ items: [{ kind: 'add', action: '旧记录' }], total: 1 });
  await loading;
  assert.equal(count.textContent, 0);
  assert.doesNotMatch(box.innerHTML, /旧记录/);
});
