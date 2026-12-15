'use strict';

// 只运行前端工厂。列表、确认、进度和所有写操作都在内存中模拟。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.resolve(__dirname, '../../web/static/wallpaper/wallpaper-trash.js');
const source = fs.readFileSync(file, 'utf8');
const url = '/api/wallpaper/trash';
const noop = () => {};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function list(ids, refs) {
  return {
    ok: true,
    items: ids.map(id => ({ id, name: 'demo-' + id + '.png', size: 42 })),
    library_items: refs.map(entry_id => ({ entry_id, name: 'ref-' + entry_id, labels: [] })),
  };
}

function setup() {
  const state = {
    kind: 'wallpaper', allow: true, row: list([7], ['lib:A']),
    reads: [], posts: [], confirms: [], keys: [], errors: [], binds: 0, badges: 0,
    WFA: { busy: false },
  };
  const nodes = {};
  const $ = key => nodes[key] ??= {
    innerHTML: '', textContent: '', addEventListener(type) { if (type === 'click') state.binds++; },
  };
  const window = {};
  const confirm = message => { state.confirms.push(message); return state.allow; };
  vm.runInNewContext(source, { window, confirm }, { filename: file });
  const api = route => {
    state.reads.push(route);
    return state.row;
  };
  const wallPost = async (route, body) => {
    state.posts.push([route, JSON.parse(JSON.stringify(body))]);
    if (state.hold) await state.hold.promise;
    if (state.fail) throw new Error('模拟失败');
    // 首批完成后刷新列表，加入刚出现的引用。不能在第二批把它一起处理。
    state.row = list([], ['lib:new']);
    return { ok: true, done: 1, failed: [] };
  };
  async function runWithProgress(job) {
    state.keys.push(job.key);
    assert.equal(job.host, '#op-progress-host');
    let result;
    try { result = await job.request.run(); }
    catch (err) { await job.onError(err); return; }
    await job.onDone(result);
  }
  const task = window.VixiqWallpaperTrash.create({
    shared: { WFA: state.WFA }, $, api, wallPost, runWithProgress,
    libraryTrash: { getKind: () => state.kind },
    esc: String, fmtSize: String, safeThumb: () => 'MASK',
    loadTrashBadge: () => state.badges++, wallFilesLoad: noop, openLibModal: noop,
    toast: (text, type) => { if (type === 'err') state.errors.push(text); },
  });
  return { task, state, $ };
}

async function staleLists() {
  const { task, state, $ } = setup();
  for (const mode of ['success', 'failure']) {
    const old = deferred();
    state.row = old.promise;
    const pending = task.wallTrashLoad();
    state.row = list([99], []);
    await task.wallTrashLoad();
    const html = $('#trash-result').innerHTML;
    const badges = state.badges;
    assert.match(html, /demo-99\.png/);
    if (mode === 'success') old.resolve(list([], []));
    else old.reject(new Error('过时的请求'));
    await pending;
    assert.equal($('#trash-result').innerHTML, html);
    assert.equal($('#trash-restore-all').disabled, false);
    assert.equal(state.badges, badges);
  }
  const late = deferred();
  state.row = late.promise;
  const pending = task.wallTrashLoad();
  state.kind = 'artwork';
  $('#trash-result').innerHTML = '图库';
  late.resolve(list([21], []));
  await pending;
  assert.equal($('#trash-result').innerHTML, '图库');
  assert.equal(state.binds, 1);
}

async function mixed(action) {
  const { task, state } = setup();
  await task.wallTrashLoad();
  state.allow = false;
  await task.wallTrashAll(action);
  assert.equal(state.confirms.length, 1);
  assert.deepEqual(state.posts, []);
  state.allow = true;
  state.WFA.busy = true;
  await task.wallTrashAll(action);
  assert.deepEqual(state.posts, []);
  state.WFA.busy = false;
  state.confirms.length = 0;
  state.hold = deferred();
  const first = task.wallTrashAll(action);
  assert.equal(state.WFA.busy, true);
  const duplicate = task.wallTrashAll(action);
  state.hold.resolve();
  await Promise.all([first, duplicate]);
  assert.equal(state.confirms.length, 1);
  assert.equal(state.WFA.busy, false);
  assert.deepEqual(state.keys, ['wall-trash-act', 'wall-trash-lib-act']);
  assert.deepEqual(state.posts, [
    [url + '/' + action, { ids: [7] }],
    [url + '/library/' + action, { entry_ids: ['lib:A'] }],
  ]);
  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.reads, [url, url, url]);
}

async function retry() {
  const { task, state, $ } = setup();
  state.row = list([], []);
  await task.wallTrashLoad();
  assert.equal($('#trash-purge-all').disabled, true);
  await task.wallTrashAll('restore');
  assert.equal(state.confirms.length, 0);
  state.row = list([8], []);
  await task.wallTrashLoad();
  state.fail = true;
  await task.wallTrashAll('restore');
  assert.deepEqual(state.errors, ['模拟失败']);
  assert.equal(state.WFA.busy, false);
  state.fail = false;
  await task.wallTrashAll('restore');
  assert.equal(state.posts.length, 2);
  assert.deepEqual(state.posts[1], [url + '/restore', { ids: [8] }]);
  assert.equal(state.WFA.busy, false);
}

(async () => {
  await staleLists();
  await mixed('restore');
  await mixed('purge');
  await retry();
  console.log('NODE OK');
})().catch(err => { console.error(err); process.exitCode = 1; });
