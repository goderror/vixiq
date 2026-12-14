// 离线执行页面的事件监听和操作记录请求，所有网络响应均由测试提供。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const src = require('node:fs').readFileSync(path.join(__dirname, '../../web/static/app.js'), 'utf8');

function section(from, to) {
  const start = src.indexOf(from), end = src.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return src.slice(start, end);
}

test('活动上报跳过密码和密钥控件，普通点击、输入与快捷键仍上报', () => {
  const handlers = {}, timers = new Set(), events = [];
  const addEventListener = (name, fn) => { handlers[name] = fn; };
  vm.runInNewContext(section('const _actQ =', 'initDirtyBaseline();'), {
    window: { addEventListener }, document: { addEventListener },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    fetch(url, opts) {
      events.push(...JSON.parse(opts.body).events);
      return Promise.resolve();
    },
  });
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
  const box = {}, messages = [];
  let data = { items: [{ kind: 'add', action: '导入图片' }], total: 1 };
  const window = {
    confirm: () => true, toast: (msg, type) => messages.push(type),
    $: id => id === '#op-list' ? box : null, $$: () => [],
    fetch: async () => ({ ok: data.status === 'ok' || !!data.items,
      status: data.need_pin ? 401 : data.status === 'error' ? 500 : 200, json: async () => data }),
  };
  window.window = window;
  vm.runInNewContext(section('async function api(url', 'const R18_MASK_SVG') +
    section('let _opFilter =', 'window.loadOperations ='), window);
  await window.loadOperations();
  assert.match(box.innerHTML, /导入图片/);
  for (data of [{ status: 'error', error: '文件占用' }, { ok: false, need_pin: true }]) {
    await window.loadOperations();
    assert.match(box.innerHTML, /导入图片/);
    messages.length = 0;
    await window.clearOperations();
    assert.match(box.innerHTML, /导入图片/);
    assert.deepEqual(messages, ['err']);
  }
  data = { status: 'ok', cleared: 1 };
  await window.clearOperations();
  assert.equal(messages.at(-1), 'ok');
  assert.equal(window._opData.total, 0);
  assert.doesNotMatch(box.innerHTML, /导入图片/);
});
