// 只运行页面的事件分发和退出逻辑。HTTP、页面关闭和计时器都由测试模拟。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const source = require('node:fs').readFileSync(path.join(__dirname, '../../web/static/app.js'), 'utf8');

function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

function screen() {
  const masks = [], timers = [], errors = [];
  const page = {
    document: {
      createElement: () => ({ style: {} }),
      getElementById: id => masks.find(m => m.id === id),
      body: { appendChild: node => masks.push(node) },
    },
    setTimeout: fn => timers.push(fn),
    toast: (msg, level) => errors.push([msg, level]),
    confirm: () => true,
    close: () => { page.closed = true; },
    api: async (url, opts) => {
      assert.equal(url, '/api/app/quit');
      assert.equal(opts.method, 'POST');
      return page.reply;
    },
  };
  page.window = page;
  vm.runInNewContext(section('function handleEvent(ev)', 'function activateTabByFocus()') +
    section('function showExitMask()', '// ============ 🧭'), page);
  return { page, masks, timers, errors };
}

test('拒绝、启动失败或缺少确认时不关页面，重试成功后只关闭一次', async () => {
  const { page, masks, timers, errors } = screen();
  for (const result of [null, { need_pin: true }, { status: 'error', error: '启动失败' }]) {
    page.reply = result;
    await page.quitApp();
    assert.equal(errors.at(-1)[1], 'err');
    assert.equal(masks.length, 0);
    assert.equal(timers.length, 0);
  }
  assert.equal(errors.length, 3);
  page.reply = { status: 'quitting' };
  await page.quitApp();
  page.handleEvent({ type: 'app_quit' });
  assert.equal(masks.length, 1);
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(page.closed, true);
});

test('退出广播先到时不把断连误报为失败，单独断连仍可重试', async () => {
  const { page, masks, timers, errors } = screen();
  page.api = async () => { throw new Error('断连'); };
  await page.quitApp();
  assert.equal(errors.length, 1);
  assert.equal(masks.length, 0);
  page.handleEvent({ type: 'app_quit' });
  await page.quitApp();
  assert.equal(errors.length, 1);
  assert.equal(timers.length, 1);
});

test('取消退出不请求后端，另一页面已经开始退出时跟随关闭', async () => {
  const { page, masks } = screen();
  let count = 0;
  page.api = async () => { count++; return { status: 'already_quitting' }; };
  page.confirm = () => false;
  await page.quitApp();
  assert.equal(count, 0);
  page.confirm = () => true;
  await page.quitApp();
  assert.equal(count, 1);
  assert.equal(masks.length, 1);
});
