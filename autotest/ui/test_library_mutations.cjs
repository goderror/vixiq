'use strict';
// 隔离回归: 用 new Function 注入完整工厂, 仅依赖 node 标准库, 不接触真实网络/数据
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const STATIC_DIR = path.resolve(__dirname, '..', '..', 'web', 'static');
const SRC = {
  pages: fs.readFileSync(path.join(STATIC_DIR, 'library/library-pages.js'), 'utf8'),
  batch: fs.readFileSync(path.join(STATIC_DIR, 'library/library-batch.js'), 'utf8'),
  trash: fs.readFileSync(path.join(STATIC_DIR, 'library/library-trash.js'), 'utf8'),
};

// ---------- 极简 DOM ----------
function makeClassList() {
  const set = new Set();
  return {
    add: (...c) => c.forEach(x => set.add(x)),
    remove: (...c) => c.forEach(x => set.delete(x)),
    toggle: (c, on) => { const v = on === undefined ? !set.has(c) : !!on; v ? set.add(c) : set.delete(c); return v; },
    contains: c => set.has(c),
    get value() { return [...set].join(' '); },
  };
}

function makeEl(tag, id) {
  return {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    dataset: {},
    style: {},
    classList: makeClassList(),
    _html: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    _listeners: {},
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    closest() { return null; },
  };
}

// ---------- 公共 mock ----------
function makeFixture() {
  const els = new Map();
  const id = x => { if (!els.has(x)) els.set(x, makeEl('div', x)); return els.get(x); };
  const $ = sel => (sel.startsWith('#') ? id(sel.slice(1)) : null);
  // $$ 可配置: 需要按选择器返回元素列表时由用例设置返回函数
  let $$Impl = () => [];
  const $$ = sel => $$Impl(sel);
  const setQueryAll = f => { $$Impl = f; };
  const toasts = [];
  const alerts = [];
  const modal = { title: null, html: null, opens: 0, closes: 0 };
  const logs = { loadLibrary: 0, loadStats: 0, loadLibFacets: 0, loadTrashBadge: 0, wallLoad: 0, wallAll: [] };
  const confirmQueue = [];
  const confirmLog = [];
  let seq = 0;
  const calls = [];
  const view = { libDataView: 'artwork' };
  const selection = new Set();
  const handlers = {};

  const api = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: (opts && opts.method) || 'GET', body });
    const h = handlers[url] || handlers[url.split('?')[0]];
    if (!h) return { status: 'ok' };
    return h(body, opts);
  };
  const apiErr = r => (r && r.status === 'error' ? (r.error || r.message || 'err') : '');
  const esc = s => String(s == null ? '' : s);
  const esq = s => esc(s);
  const toast = (m, kind) => { toasts.push({ m, kind }); };
  const alertFn = m => { alerts.push(String(m)); };
  const confirmFn = m => { confirmLog.push(String(m)); const v = confirmQueue.shift(); return v === undefined ? true : v; };

  const libraryView = { getState: () => view };
  const librarySelection = {
    get size() { return selection.size; },
    keys: () => [...selection],
    remove: k => selection.delete(String(k)),
  };
  const libSelectionContext = () => (handlers.__ctx ? handlers.__ctx() : []);
  const facetData = { authors: [] };
  const opModalSeq = () => seq;
  const opModalSame = s => s === seq;
  const openLibModal = (title, html) => { modal.title = title; modal.html = html; modal.opens++; seq++; };
  const closeLibModal = () => { modal.closes++; seq++; };

  // runWithProgress: 正确处理 request.run / validate / onDone / onError (语义对齐真实实现)
  const runWithProgress = async cfg => {
    const req = cfg.request || {};
    let out;
    try {
      out = await req.run();
    } catch (e) {
      if (cfg.onError) cfg.onError(e);
      return { ok: false, error: e };
    }
    // validate 可能同步返回"错误信息字符串"或 Promise
    const msg = req.validate ? await req.validate(out) : '';
    if (msg) {
      const e = new Error(String(msg));
      if (cfg.onError) cfg.onError(e);
      return { ok: false, error: e };
    }
    if (cfg.onDone) await cfg.onDone(out);
    return { ok: true, out };
  };

  const window = {};
  const fn = new Function('window', 'confirm', 'alert', 'document', 'setInterval', 'clearInterval',
    SRC.pages + '\n' + SRC.batch + '\n' + SRC.trash + '\nreturn window;');
  fn(window, confirmFn, alertFn, { querySelector: $, querySelectorAll: $$ },
    () => 0, () => {});

  const pages = window.VixiqLibraryPages.create({
    $, $$, api, apiErr, esc, esq, toast, libraryView, librarySelection, libSelectionContext,
    loadLibrary: () => logs.loadLibrary++, loadStats: () => logs.loadStats++,
    loadLibFacets: async () => logs.loadLibFacets++, loadTrashBadge: () => logs.loadTrashBadge++,
    openLibModal, closeLibModal, opModalSeq, opModalSame, runWithProgress,
  });

  const batch = window.VixiqLibraryBatch.create({
    $, $$, api, apiErr, esc, esq, toast, libraryView, librarySelection,
    parsePageKey: pages.parsePageKey, facetData,
    loadLibFacets: async () => logs.loadLibFacets++, loadLibrary: () => logs.loadLibrary++,
    loadStats: () => logs.loadStats++, sourceOptions: () => '',
    onSourceCustom: () => {}, makeEditAuthorCombo: () => {},
    resolveAuthorInput: (v, aid) => ({ author_id: aid || v }),
    askAuthorConflict: () => {}, openLibModal, closeLibModal, opModalSeq, opModalSame, runWithProgress,
  });

  const trash = window.VixiqLibraryTrash.create({
    $, $$, api, apiErr, esc, toast, safeThumb: s => s,
    loadLibrary: () => logs.loadLibrary++, loadStats: () => logs.loadStats++,
    loadLibFacets: async () => logs.loadLibFacets++,
    runWithProgress, opProgressHtml: () => '', opProgressPaint: () => {}, opRevealProgressIn: () => {},
    wallTrashLoad: () => { logs.wallLoad++; }, wallTrashAll: (a) => { logs.wallAll.push(a); },
  });

  const post = (url, fn2) => { handlers[url] = fn2; };

  return {
    $, $$, setQueryAll, id, els, toasts, alerts, modal, logs, calls, view, selection,
    confirmQueue, confirmLog, pages, batch, trash, post, handlers,
    lastToast: () => toasts[toasts.length - 1] || {},
  };
}

// ---------- 测试 ----------
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('批量编辑: 打开后选择变化仍固定目标; 图片按作品去重', async t => {
  t.view.libDataView = 'image';
  ['7|0', '7|2', '9|1'].forEach(k => t.selection.add(k));
  await t.batch.openBatchEdit();
  assert.ok(/3 张图片（2 个作品）/.test(t.modal.title), t.modal.title);

  // 选择变化不应改变已确认的目标
  t.selection.add('99|0');
  t.selection.delete('9|1');

  // 只勾选「修改类型」, 通过 $ 选择器读取 checked
  const typeChk = makeEl('input');
  typeChk.dataset = { k: 'type' };
  typeChk.checked = true;
  t.els.set('lib-modal .be-chk[data-k="type"]', typeChk);
  t.els.set('be-type', Object.assign(t.id('be-type'), { value: '1' }));

  t.post('/api/library/batch-update', () => ({ status: 'ok', updated: 2, name: 'N' }));
  await t.batch.saveBatchEdit();
  const req = t.calls.filter(c => c.url === '/api/library/batch-update').pop();
  assert.deepEqual(req.body.ids, ['7', '9']);
  assert.equal(req.body.illust_type, 1);
  assert.equal(t.lastToast().kind, 'ok');
  assert.equal(t.selection.size, 1, '成功仅移除已处理项, 新选的 99|0 保留');
  assert.equal(t.selection.has('99|0'), true);
});

test('批量编辑: 失败保留选择', async t => {
  t.selection.add('a1');
  await t.batch.openBatchEdit();
  const chk = makeEl('input');
  chk.dataset = { k: 'type' };
  chk.checked = true;
  t.els.set('lib-modal .be-chk[data-k="type"]', chk);
  t.els.set('be-type', Object.assign(t.id('be-type'), { value: '0' }));
  t.post('/api/library/batch-update', () => ({ status: 'error', error: 'boom' }));
  await t.batch.saveBatchEdit();
  assert.equal(t.selection.has('a1'), true);
  assert.ok(/批量编辑失败/.test(t.lastToast().m), t.lastToast().m);
});

test('批量编辑: 保存期间再次打开窗口且旧回包为冲突时保留选择且不误报', async t => {
  t.selection.add('c1');
  await t.batch.openBatchEdit();
  const chk = makeEl('input');
  chk.dataset = { k: 'type' };
  chk.checked = true;
  t.els.set('lib-modal .be-chk[data-k="type"]', chk);
  t.els.set('be-type', Object.assign(t.id('be-type'), { value: '1' }));

  let resolveOld;
  t.post('/api/library/batch-update', () => new Promise(res => { resolveOld = res; }));
  const p = t.batch.saveBatchEdit();
  await new Promise(r => setImmediate(r));
  const opensBefore = t.modal.opens;
  const closesBefore = t.modal.closes;
  await t.batch.openBatchEdit();
  resolveOld({ status: 'conflict', conflicts: [] });
  await p;
  assert.equal(t.selection.has('c1'), true, '旧批量作者冲突回包后选择保留');
  assert.equal(t.modal.closes, closesBefore, '旧回包不得关闭新窗口');
  assert.ok(!t.toasts.some(x => x.kind === 'ok'), '旧回包不应出现成功 toast');
  assert.equal(t.modal.opens, opensBefore + 1, '新窗口已实际打开');
});

test('合并: 固定目标, 成功仅移除已处理项', async t => {
  t.view.libDataView = 'image';
  ['5|0', '5|1'].forEach(k => t.selection.add(k));
  t.handlers.__ctx = () => [{ artwork_id: '5', origin: 'merged', page_num: 0, _key: '5|0', title: 'T' }];
  await t.pages.openMergeImages();
  assert.ok(/合并 2 张图片/.test(t.modal.title));
  t.selection.add('8|0');

  t.setQueryAll(sel => (sel.indexOf('merge-target') >= 0
    ? [{ value: 'existing', checked: true }] : []));
  t.id('merge-existing').value = '5';

  t.post('/api/library/merge-pages', () => ({
    status: 'ok', pages_moved: 2, target_id: '5', files_moved: 2, artworks_removed: [],
  }));
  await t.pages.saveMergeImages();
  const req = t.calls.filter(c => c.url === '/api/library/merge-pages').pop();
  assert.deepEqual(req.body, {
    items: [{ artwork_id: '5', page_num: 0 }, { artwork_id: '5', page_num: 1 }],
    target: 'existing', target_id: '5',
  });
  assert.equal(t.selection.has('5|0'), false);
  assert.equal(t.selection.has('5|1'), false);
  assert.equal(t.selection.has('8|0'), true, '失败/未处理项保留');
});

test('合并失败: 保留选择', async t => {
  t.view.libDataView = 'image';
  ['5|0', '6|0'].forEach(k => t.selection.add(k));
  t.handlers.__ctx = () => [{ artwork_id: '5', origin: 'merged', page_num: 0, _key: '5|0' },
    { artwork_id: '6', origin: 'merged', page_num: 0, _key: '6|0' }];
  await t.pages.openMergeImages();
  t.setQueryAll(sel => (sel.indexOf('merge-target') >= 0
    ? [{ value: 'existing', checked: true }] : []));
  t.id('merge-existing').value = '5';
  t.post('/api/library/merge-pages', () => ({ status: 'error', message: '冲突' }));
  await t.pages.saveMergeImages();
  assert.equal(t.selection.size, 2);
  assert.ok(/合并失败/.test(t.lastToast().m), t.lastToast().m);
});

test('拆分: 每张独立成作品, 成功仅移除已处理项; 失败保留', async t => {
  t.view.libDataView = 'image';
  ['5|0', '5|1'].forEach(k => t.selection.add(k));
  t.handlers.__ctx = () => [{ artwork_id: '5', origin: 'merged', page_num: 0, _key: '5|0' },
    { artwork_id: '5', origin: 'merged', page_num: 1, _key: '5|1' }];
  await t.pages.openSplitImages();
  t.selection.add('x|0');
  t.setQueryAll(sel => (sel.indexOf('split-mode') >= 0
    ? [{ value: 'each', checked: true }] : []));

  t.post('/api/library/split-pages', () => ({ status: 'error', error: '失败A' }));
  await t.pages.saveSplitImages();
  assert.equal(t.selection.has('5|0'), true, '失败保留');
  assert.equal(t.selection.has('5|1'), true);
  assert.ok(/拆分失败/.test(t.lastToast().m), t.lastToast().m);

  t.post('/api/library/split-pages', () => ({ status: 'ok', pages_moved: 2, artworks_removed: ['5'] }));
  await t.pages.saveSplitImages();
  assert.equal(t.selection.has('5|0'), false);
  assert.equal(t.selection.has('5|1'), false);
  assert.equal(t.selection.has('x|0'), true);
});

test('单删与批删失败', async t => {
  t.selection.add('11');
  t.post('/api/library/delete', () => ({ status: 'error', error: '删不动' }));
  await t.pages.libDeleteOne('11');
  assert.equal(t.selection.has('11'), true);
  assert.ok(/移入回收站失败/.test(t.lastToast().m), t.lastToast().m);
  assert.equal(t.confirmLog.length, 1);

  // 批删(作品视图)失败: 保留选择
  t.selection.add('12');
  await t.pages.libBatchDelete();
  assert.equal(t.selection.has('11'), true);
  assert.equal(t.selection.has('12'), true);
  assert.ok(/移入回收站失败/.test(t.lastToast().m), t.lastToast().m);
});

test('批删 need_choice: 取消请求一次并保留选择', async t => {
  t.view.libDataView = 'image';
  const key = '11|0';
  t.selection.add(key);
  let n = 0;
  t.post('/api/library/delete-pages', () => {
    n++;
    if (n === 1) return { status: 'need_choice', would_empty_labels: ['《标题》'] };
    return { status: 'ok', deleted: 1 };
  });
  const p = t.pages.libBatchDelete();
  await new Promise(r => setImmediate(r));
  assert.equal(n, 1, '先发出首个请求');
  t.id('emp-cancel').onclick();
  await p;
  assert.equal(n, 1, '取消后仅请求一次');
  assert.equal(t.selection.has(key), true, '取消后选择保留');
});

test('批删 need_choice: 保留(emp-keep)后第二次 cascade_choice 正确', async t => {
  t.view.libDataView = 'image';
  const key = '11|0';
  t.selection.add(key);
  const bodies = [];
  t.post('/api/library/delete-pages', body => {
    bodies.push(body);
    if (bodies.length === 1) return { status: 'need_choice', would_empty_labels: ['《标题》'] };
    return { status: 'ok', deleted: 1 };
  });
  const p = t.pages.libBatchDelete();
  await new Promise(r => setImmediate(r));
  t.id('emp-keep').onclick();
  await p;
  assert.equal(bodies.length, 2, '完成需两次请求');
  assert.deepEqual(bodies[0].items, bodies[1].items);
  assert.equal(bodies[1].cascade_choice, 'keep');
  assert.equal(t.selection.has(key), false, '成功后移除已处理项');
});

test('批删 need_choice: 移回收站(emp-trash)后第二次 cascade_choice 正确', async t => {
  t.view.libDataView = 'image';
  const key = '11|0';
  t.selection.add(key);
  const bodies = [];
  t.post('/api/library/delete-pages', body => {
    bodies.push(body);
    if (bodies.length === 1) return { status: 'need_choice', would_empty_labels: ['《标题》'] };
    return { status: 'ok', deleted: 1 };
  });
  const p = t.pages.libBatchDelete();
  await new Promise(r => setImmediate(r));
  t.id('emp-trash').onclick();
  await p;
  assert.equal(bodies.length, 2, '完成需两次请求');
  assert.deepEqual(bodies[0].items, bodies[1].items);
  assert.equal(bodies[1].cascade_choice, 'trash');
  assert.equal(t.selection.has(key), false, '成功后移除已处理项');
});

test('回收站: 同类型两次请求后发先至, 迟到回包不覆盖', async t => {
  const listCalls = [];
  t.handlers['/api/library/trash/list'] = () => new Promise(res => listCalls.push(res));
  t.post('/api/library/trash/restore/task', () => ({ task: { state: 'idle', total: 0 } }));

  const p1 = t.trash.loadTrash();
  const p2 = t.trash.loadTrash();
  assert.equal(listCalls.length, 2, '两次请求已发出');
  // 后发先至: 第二次先回
  listCalls[1]({ items: [{ artwork_id: 'NEW', title: '新' }] });
  await p2;
  const htmlAfterSecond = t.id('trash-result').innerHTML;
  assert.ok(/NEW/.test(htmlAfterSecond), '第二次结果已渲染');
  // 第一次迟到回包: 不得覆盖
  listCalls[0]({ items: [{ artwork_id: 'OLD', title: '旧' }] });
  await p1;
  const htmlAfterFirst = t.id('trash-result').innerHTML;
  assert.equal(htmlAfterFirst, htmlAfterSecond, '迟到回包被丢弃');
  assert.ok(!/OLD/.test(htmlAfterFirst));
});

test('回收站: 单项恢复错误走 toast 且不崩', async t => {
  t.post('/api/library/trash/restore', () => ({ status: 'error', error: '恢复炸了' }));
  await t.trash.trashRestoreArtwork('33');
  assert.ok(/恢复失败/.test(t.lastToast().m), t.lastToast().m);
  const req = t.calls.filter(c => c.url === '/api/library/trash/restore').pop();
  assert.deepEqual(req.body, { ids: ['33'] });

  await t.trash.trashRestorePage('33', 2);
  const req2 = t.calls.filter(c => c.url === '/api/library/trash/restore').pop();
  assert.deepEqual(req2.body, { items: [{ artwork_id: '33', page_num: 2 }] });
});

test('回收站: 清空两次确认, 取消则不请求', async t => {
  // 第一次确认取消
  t.confirmQueue.push(false);
  t.post('/api/library/trash/purge', () => ({ deleted: 1, recycled: 1 }));
  await t.trash.trashPurgeAll();
  assert.equal(t.calls.filter(c => c.url === '/api/library/trash/purge').length, 0, '取消不发请求');

  // 第二次确认取消
  t.confirmQueue.push(true, false);
  await t.trash.trashPurgeAll();
  assert.equal(t.calls.filter(c => c.url === '/api/library/trash/purge').length, 0, '第二次取消也不发请求');

  // 两次都确认 -> 发请求
  t.confirmQueue.push(true, true);
  t.post('/api/library/trash/purge', () => ({ deleted: 3, recycled: 2, recycle_failed: [] }));
  await t.trash.trashPurgeAll();
  const req = t.calls.filter(c => c.url === '/api/library/trash/purge').pop();
  assert.deepEqual(req.body, { all: true });
  assert.ok(/已彻底删除 3 项/.test(t.lastToast().m), t.lastToast().m);
});

test('回收站: 清空失败走 onError(validate)', async t => {
  t.confirmQueue.push(true, true);
  t.post('/api/library/trash/purge', () => ({ status: 'error', error: '卸载失败' }));
  await t.trash.trashPurgeAll();
  assert.ok(/彻底删除失败/.test(t.lastToast().m), t.lastToast().m);
});

test('回收站: 壁纸分流', async t => {
  await t.trash.trashSwitchKind('wallpaper');
  assert.equal(t.trash.getKind(), 'wallpaper');
  assert.equal(t.logs.wallLoad, 1, '切到壁纸走 wallTrashLoad');

  await t.trash.trashPurgeAll();
  assert.deepEqual(t.logs.wallAll, ['purge']);
  assert.equal(t.calls.filter(c => c.url === '/api/library/trash/purge').length, 0, '壁纸不走进通用清空');

  await t.trash.trashRestoreAll();
  assert.deepEqual(t.logs.wallAll, ['purge', 'restore']);
  assert.equal(t.confirmLog.length, 0, '壁纸分流不弹通用确认');
});

test('回收站: 恢复全部流程(非壁纸)', async t => {
  t.trash.trashSwitchKind('artwork');
  t.post('/api/library/trash/list', () => ({ items: [{ artwork_id: '77' }] }));
  t.post('/api/library/trash/restore/task', () => ({ status: 'ok', task: { state: 'done', total: 1, done: 1 } }));
  t.confirmQueue.push(true);
  await t.trash.trashRestoreAll();
  const progressCalls = t.calls.filter(c => c.url === '/api/library/trash/restore/task' && c.method === 'POST');
  assert.equal(progressCalls.length, 1, 'GET 轮询不应产生多余 POST');
  assert.deepEqual(progressCalls[0].body, { kind: 'artwork', ids: ['77'] });
});

(async () => {
  let failed = 0;
  for (const c of tests) {
    const t = makeFixture();
    try {
      await c.fn(t);
      console.log('ok   - ' + c.name);
    } catch (e) {
      failed++;
      console.error('FAIL - ' + c.name + '\n  ' + (e && e.stack ? e.stack : e));
    }
  }
  if (failed) {
    console.error('\n' + failed + ' 个用例失败');
    process.exit(1);
  }
  console.log('NODE OK', tests.length);
})().catch(e => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
