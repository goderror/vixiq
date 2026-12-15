// 仅用模拟收件箱和手动时钟运行真实模块。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const noop = () => {};
const picks = ['a.png', 'not_found/a.png'].map((rel, i) => ({
  dataset: { rel, name: 'a.png' }, checked: !i,
}));
const querySelectorAll = s => s.includes(':checked') ? picks.filter(p => p.checked) : picks;
const elements = new Map();
function $(s) {
  if (!elements.has(s)) {
    const handlers = {};
    elements.set(s, {
      handlers, dataset: { init: '1' }, style: {}, value: '', querySelectorAll,
      addEventListener(k, fn) { assert.ok(!handlers[k], s + k); handlers[k] = fn; },
      click() { return handlers.click(); },
    });
  }
  return elements.get(s);
}
const timers = new Set(), messages = [], reads = [], calls = [], adopted = [];
const context = vm.createContext({
  window: {}, document: $('document'), console, confirm: () => true,
  setTimeout(fn) { timers.add(fn); return fn; },
  clearTimeout(fn) { timers.delete(fn); },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web/static/search/reverse-search.js'), 'utf8'), context);
let reply = { status: 'started' };
const search = context.window.VixiqReverseSearch.create({
  $, esc: String, safeThumb: () => '', toast: m => messages.push(m),
  api: async (...args) => { calls.push(args); return reply; },
  opFetchJson: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
  getOpState: () => ({}), renderReverseTasks: noop, renderReverseProgress: noop,
  beginRun: noop, clearReverseTasks: noop, revAdopt: rels => adopted.push(...rels),
  revAdoptRepaint: noop, revUploadRepaint: noop,
});
const state = running => ({
  pending: picks.map(p => p.dataset), image_files: 2, scan_dir: 'test',
  progress: { running, phase: running ? 'search' : 'done' },
  last_result: { time: new Date().toISOString() },
});
async function tick(running) {
  assert.equal(timers.size, 1);
  const promise = [...timers][0]();
  const request = reads.shift();
  if (running === null) request.reject(new Error('offline'));
  else request.resolve(state(running));
  await promise;
}
(async () => {
  search.bind();
  search.bind();
  const older = search.loadReverseStatus(), newer = search.loadReverseStatus();
  reads.pop().resolve(state(false));
  await newer;
  reads.shift().resolve(state(true));
  await older;
  const run = $('#reverse-run');
  assert.equal(run.disabled, false);
  assert.equal(timers.size, 0);
  assert.equal(($('#reverse-pending-grid').innerHTML.match(/\bchecked\b/g) || []).length, 1);
  $('document').handlers.click({ target: { closest: () => ({ dataset: {
    reverseAction: 'adopt', rel: 'not_found/a.png',
  } }) } });
  assert.deepEqual(adopted, ['not_found/a.png']);
  await $('#reverse-run-sel').click();
  assert.equal(calls[0][0], '/api/reverse/run');
  assert.equal(run.disabled, true);
  await tick(true);
  assert.equal(run.disabled, true);
  assert.ok(!messages.some(m => m.includes('反搜完成')));
  await tick(false);
  assert.equal(messages.filter(m => m.includes('反搜完成')).length, 1);
  assert.equal(run.disabled, false);
  assert.equal(timers.size, 0);
  reply = { status: 'error', error: 'busy' };
  await run.click();
  assert.ok(messages.at(-1).includes('busy'));
  assert.equal(run.disabled, false);
  await tick(true);
  for (let i = 0; i < 3; i++) await tick(null);
  assert.equal(run.disabled, false);
  assert.equal(timers.size, 0);
  assert.ok(messages.some(m => m.includes('无法确认反搜进度')));
  await $('#reverse-clear-result').click();
  assert.ok(messages.at(-1).includes('busy'));
  console.log('NODE OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
