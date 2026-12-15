'use strict';

// 完整加载两个业务模块，只替换 DOM、请求、进度与时钟。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function fixture() {
  const window = {};
  const calls = [], toasts = [], timers = new Map(), nodes = new Map();
  const modal = { html: '', seq: 0, open: false };
  const env = { checks: [], keys: [], confirm: true, refreshes: 0 };
  let nextTimer = 0;
  const noop = () => {};
  function $(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      innerHTML: '', textContent: '', style: {}, dataset: {}, addEventListener: noop,
      classList: { add: noop, remove: noop, toggle: noop },
    });
    return nodes.get(selector);
  }
  const docListeners = { change: [] };
  const document = {
    querySelector: $, addEventListener: (type, handler) => { (docListeners[type] = docListeners[type] || []).push(handler); },
    querySelectorAll: s => s.includes('.claim-pick') ? env.checks.filter(c => !s.includes(':checked') || c.checked) : [],
  };
  for (const name of ['library-sources', 'library-claims']) {
    const code = fs.readFileSync(path.join(__dirname, '../../web/static/library', name + '.js'), 'utf8');
    new Function('window', 'document', 'confirm', 'setInterval', 'clearInterval', code)(
      window, document, () => env.confirm, fn => { timers.set(++nextTimer, fn); return nextTimer; },
      id => timers.delete(id));
  }
  const api = async (url, options = {}) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    return env.reply(url, body);
  };
  const common = {
    $, api, apiErr: r => !r || r.status === 'error' ? r?.error || '失败' : '',
    esc: v => String(v ?? ''), toast: (...args) => toasts.push(args),
    openLibModal: (title, html) => { modal.seq++; modal.open = true; modal.html = html; },
    closeLibModal: () => { modal.open = false; },
    opModalSeq: () => modal.seq, opModalSame: seq => modal.open && seq === modal.seq,
    loadLibrary: () => { env.refreshes++; },
  };
  const claims = window.VixiqLibraryClaims.create({
    ...common, loadStats: noop, loadLibFacets: noop, openTidyPreview: noop,
  });
  const sources = window.VixiqLibrarySources.create({
    ...common, claimPixiv: claims.claimPixiv, switchTab: noop, SITE_BADGE: {},
    renderReverseTasks: noop, loadReverseStatus: noop, libSelectionContext: () => [],
    librarySelection: { keys: () => [...env.keys] },
    runWithProgress: async cfg => {
      let result;
      if (cfg.task) {
        await cfg.task.start();
        const state = await cfg.task.read();
        cfg.task.onState?.(state);
        result = cfg.task.map.result(state);
      } else {
        result = await cfg.request.run({ report: noop });
      }
      await cfg.onDone?.(result);
    },
  });
  return Object.assign(env, { $, modal, claims, sources, timers, toasts, calls, docListeners,
    open: common.openLibModal, result: () => $('#rev-gallery-result').innerHTML });
}

const hit = id => ({ status: 'hit', artwork_id: id, site: 'pixiv', label: 'Pixiv',
  matched_artwork_id: id === 'local_a' ? '70001' : '70002',
  url: 'https://example.invalid/' + id, author_name: '示例', handle: 'mock' });
const batch = (...ids) => ({ items: ids.map(hit), done: ids.length, total: ids.length });
const plan = (id, target) => ({ old_id: id, pixiv_id: target, title: id,
  page_count: 1, pages: [{ declared_page: 0 }] });

async function latestDetection() {
  const f = fixture(), old = deferred();
  f.reply = url => url.endsWith('old') ? old.promise : { has_url: true, url: 'https://example.invalid/fresh' };
  const pending = f.sources.sourceSearch('old');
  await f.sources.sourceSearch('fresh');
  assert.match(f.modal.html, /example\.invalid\/fresh/);
  const seq = f.modal.seq;
  old.resolve({ has_url: true, url: 'https://example.invalid/old' });
  await pending;
  assert.equal(f.modal.seq, seq, '旧识别结果不得重新打开弹窗');
  assert.doesNotMatch(f.modal.html, /example\.invalid\/old/);
}

async function batchTargets() {
  const f = fixture(), first = deferred();
  f.keys = ['local_a|0', 'local_a|1', 'local_b|0'];
  f.reply = url => {
    if (url === '/api/library/batch-source-search') return { status: 'started' };
    if (url === '/api/reverse/status') return {
      status: 'ok', src_search: { running: false, batch: batch('local_a', 'foreign_item', 'local_b') },
    };
    if (url === '/api/library/source-set') return first.promise;
    return { status: 'ok' };
  };
  await f.sources.batchSourceSearch();
  assert.deepEqual(f.calls[0], { url: '/api/library/batch-source-search', body: { artwork_ids: ['local_a', 'local_b'] } });
  assert.doesNotMatch(f.result(), /foreign_item/, '本批结果不得包含其他任务的作品');
  f.confirm = false;
  await f.sources.applyAllBatchSource();
  const writes = () => f.calls.filter(c => c.url === '/api/library/source-set').map(c => c.body.artwork_id);
  assert.deepEqual(writes(), []);
  f.confirm = true;
  const applying = f.sources.applyAllBatchSource();
  await tick();
  assert.deepEqual(writes(), ['local_a']);
  f.sources.renderBatchSourceResult(batch('next_a', 'next_b'));
  const current = f.result();
  assert.match(current, /next_a/);
  first.resolve({ status: 'ok' });
  await applying;
  assert.deepEqual(writes(), ['local_a', 'local_b'], '确认后换批仍只写原来的作品');
  assert.equal(f.result(), current, '旧批次写入完成不重绘新结果');
}

async function claimOne() {
  const f = fixture(), pending = deferred();
  f.reply = () => pending.promise;
  f.open('认领', '原窗口');
  const applying = f.claims.claimPixiv('local_a', '555');
  await tick();
  assert.deepEqual(f.calls, [{ url: '/api/library/claim-pixiv', body: { artwork_id: 'local_a', pixiv_id: '555' } }]);
  f.open('其他操作', '新窗口');
  pending.resolve({ status: 'ok', title: '合成作品', pages: [{}], files_moved: 1 });
  await applying;
  assert.ok(f.modal.open, '旧认领成功不应关闭新窗口');
  assert.equal(f.modal.html, '新窗口');
  assert.equal(f.refreshes, 1);
}

function preview(f, plans) {
  const html = f.claims.claimSectionHtml({ ready: plans, mixed: [], no_id: 0 });
  f.open('整理', html);
  const checks = (html.match(/<input\b[^>]*claim-pick[^>]*>/g) || []).map(input => ({
    checked: true, dataset: {
      idx: input.match(/data-idx="(\d+)"/)[1], scan: input.match(/data-scan="([^"]+)"/)[1],
    },
  }));
  assert.equal(checks.length, plans.length);
  return checks;
}

async function claimSelected() {
  const f = fixture(), status = deferred();
  f.reply = url => url.endsWith('/status') ? status.promise : { status: 'started' };
  f.checks = preview(f, [plan('old', '333')]);
  const fresh = preview(f, [plan('local_a', '101'), plan('local_b', '102')]);
  await f.claims.startClaimBatch();
  assert.deepEqual(f.calls, [], '旧扫描的复选框不得套用新列表的下标');
  f.checks = fresh;
  f.checks[0].checked = false;
  await f.claims.startClaimBatch();
  assert.deepEqual(f.calls[0], { url: '/api/library/claim-batch', body: {
    items: [{ artwork_id: 'local_b', pixiv_id: '102' }],
  } });
  assert.equal(f.timers.size, 1);
  const [poll] = f.timers.values();
  const check1 = poll(), check2 = poll();
  await tick();
  assert.equal(f.calls.filter(c => c.url === '/api/library/claim-batch/status').length, 1, '慢轮询必须串行');
  f.open('其他操作', '新的内容');
  status.resolve({ running: false, finished_at: 'mock', total: 1, done: 1, ok: 1, failed: 0, results: [] });
  await Promise.all([check1, check2]);
  await tick();
  assert.equal(f.timers.size, 0, '结束后停止轮询');
  assert.ok(f.modal.open);
  assert.equal(f.modal.html, '新的内容');
}

async function claimBindingOnce() {
  const f = fixture();
  const section = {
    querySelector: () => f.started,
    querySelectorAll: () => f.checks.filter(c => c.checked).map(c => ({ dataset: c.dataset })),
  };
  f.started = { textContent: '', disabled: false };
  f.checks = preview(f, [plan('a', '111'), plan('b', '222')]);
  f.checks[1].checked = false;
  f.checks[0].closest = sel => sel === '.claim-pick' ? f.checks[0] : sel === '.tidy-claim-section' ? section : null;
  f.claims.bind();
  f.claims.bind();
  await tick();
  assert.equal(f.docListeners.change.length, 1, 'bind 重复后只能有一个 change 监听');
  assert.equal(f.docListeners.click.length, 1, 'bind 重复后只能有一个 click 监听');
  const event = { target: f.checks[0] };
  f.docListeners.change[0](event);
  assert.match(f.started.textContent, /1/);
  assert.equal(f.started.disabled, false);
  f.checks[0].checked = false;
  f.docListeners.change[0](event);
  assert.match(f.started.textContent, /0/);
  assert.equal(f.started.disabled, true);
  f.checks[0].checked = true;
  f.docListeners.change[0](event);
  assert.match(f.started.textContent, /1/);
  assert.equal(f.started.disabled, false);
}

async function claimStatusReject() {
  const f = fixture();
  f.checks = preview(f, [plan('local_a', '101'), plan('local_b', '102')]);
  f.reply = url => url.endsWith('/status') ? Promise.reject(new Error('boom')) : { status: 'started' };
  await f.claims.startClaimBatch();
  const [poll] = f.timers.values();
  await poll(); await tick();
  await poll(); await tick();
  await poll(); await tick();
  assert.equal(f.timers.size, 0, '连续失败后应清除轮询');
  const submitted = f.calls.filter(c => c.url === '/api/library/claim-batch').length;
  await tick();
  assert.equal(f.calls.filter(c => c.url === '/api/library/claim-batch').length, submitted, '失败后不再提交');
  assert.ok(f.toasts.some(t => t.join(' ').includes('任务可能仍在运行')), '提示应包含任务可能仍在运行');
}

async function main() {
  for (const test of [latestDetection, batchTargets, claimOne, claimSelected, claimBindingOnce, claimStatusReject]) {
    await test();
    console.log('ok', test.name);
  }
  console.log('NODE OK');
}
const timeout = setTimeout(() => { throw new Error('来源与认领测试超时'); }, 4000);
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => clearTimeout(timeout));
