'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = path.resolve(__dirname, '../../web/static/wallpaper');
const parts = ['Filters', 'Selection', 'Targets', 'Dialogs', 'Catalog',
  'Groups', 'Actions', 'Batch', 'Toolbar', 'Trash'];
function node() {
  const events = new Map();
  return {
    addEventListener(name, fn) {
      assert.ok(!events.has(name), '重复监听 ' + name);
      events.set(name, fn);
    },
    emit(name, event) { events.get(name)(event); },
  };
}
const root = node(), modal = node();
const document = Object.assign(node(), { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] });
const window = {};
const ctx = vm.createContext({ window, document });
const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
for (const key of [...parts, 'Admin']) {
  const name = 'wallpaper-' + key.toLowerCase() + '.js';
  vm.runInContext(read(name), ctx, { filename: name });
}
assert.equal(Object.keys(window).length, parts.length + 1);

let closed = 0;
const requests = [];
let result;
let lastFocus;
function create() {
  const services = {
    $: id => ({ '#tab-wallpapers': root, '#lib-modal-body': modal, '#wf-modal-content': node() })[id],
    closeLibModal: () => { closed++; },
    openLibModal() {},
    rememberModalFocus: (el, id) => { lastFocus = id; },
    fmtSize: String, opModalSeq: () => 7,
    opModalSame: n => n === 7, esc: String, toast() {},
    api: async (url, opts) => {
      assert.equal(url, '/api/wallpaper/entries/prepare');
      requests.push(JSON.parse(opts.body));
      return result;
    },
  };
  const modules = {};
  let shared;
  for (const name of parts) {
    services['create' + name] = deps => {
      assert.equal(modules[name], undefined, name + ' 仅初始化一次');
      shared ??= deps.shared;
      assert.equal(deps.shared, shared);
      return modules[name] = window['VixiqWallpaper' + name].create(deps);
    };
  }
  const admin = window.VixiqWallpaperAdmin.create(services);
  assert.equal(Object.keys(modules).length, parts.length);
  return { ...modules, admin, shared };
}

async function main() {
  const { admin, shared, Selection, Targets } = create();
  const other = create().admin.getState();
  const { WFA, WF_SEL, WF_LIB_SEL } = admin.getState();
  assert.notEqual(other.WFA, WFA);
  assert.equal(shared.WFA, WFA);
  assert.equal(WF_SEL, shared.WF_SEL);
  assert.equal(WF_LIB_SEL, shared.WF_LIB_SEL);
  admin.bind();
  admin.bind();

  const file = { name: 'a.jpg', size: 8, mtime_ns: 17 };
  const ref = { kind: 'library', entry_id: 'lib:42', revision: 2 };
  const ids = [file, ref].map(Selection.wallEntryKey);
  assert.deepEqual(ids, ['file:a.jpg', 'lib:42']);
  ids.forEach(Selection.wallSelectEntry);
  assert.equal(other.WF_SEL.size + other.WF_LIB_SEL.size, 0);
  const click = (host, wfCommand, wfArg, disabled = false) => host.emit('click', {
    target: { closest: sel => sel === '[data-wf-command]' ? { disabled, dataset: { wfCommand, wfArg } } : null },
  });
  click(root, 'constructor');
  click(root, 'wallSetScope', 'wall', true);
  assert.equal(shared.WF_SCOPE, 'library');
  click(root, 'wallSetScope', 'wall');
  assert.equal(shared.WF_SCOPE, 'wall');
  assert.equal(Selection.wallSelectedKeys().length, 0);
  Selection.wallSelectEntry('file:b.jpg');
  click(root, 'wallSetScope', 'library');
  assert.deepEqual(Array.from(Selection.wallSelectedKeys()), ids);
  admin.setData({ dir: 'samples', items: [file], library_items: [ref] });
  assert.deepEqual(Array.from(Selection.wallSelectedEntries()), [file, ref]);
  assert.equal(Selection.wallEntryById('lib:deleted'), null);
  assert.equal(Selection.wallEntryById('file:a.jpg'), file);

  const leave = name => document.emit('vixiq:tab-change', { detail: { name } });
  const seq = WFA.workSeq;
  WFA.groupSession = { state: 'preparing', modalSeq: 7 };
  leave('wallpapers');
  assert.equal(WFA.groupSession.state, 'preparing');
  leave('library');
  assert.equal(WFA.groupSession, null);
  assert.equal(WFA.workSeq, seq + 1);
  assert.equal(closed, 1);
  WFA.groupSession = { state: 'saving', modalSeq: 7 };
  leave('library');
  assert.equal(WFA.groupSession.state, 'saving');
  WFA.groupSession = { state: 'preparing', modalSeq: 5 };
  leave('library');
  assert.equal(closed, 1, '旧会话不能关闭新弹窗');
  WFA.busy = true;
  click(modal, 'wallCancel');
  assert.equal(closed, 1);
  WFA.busy = false;
  click(modal, 'wallCancel');
  assert.equal(closed, 2);

  for (const invalid of [null, [], [null], [{ name: '' }], [file, file],
    [{ kind: 'library', name: 'no id' }], [{ kind: 'library', entry_id: 'file:x' }]]) {
    await assert.rejects(Targets.wallPrepareEntries(invalid), /目标无效/);
  }
  assert.equal(requests.length, 0);
  const verified = { kind: 'file', entry_id: ids[0], content_md5: 'a'.repeat(32) };
  for (const targets of [undefined, [], [verified], [ref, verified], [verified, { ...ref, revision: -1 }],
    [{ ...verified, content_md5: '' }, ref], [verified, { ...ref, kind: 'file' }]]) {
    result = { ok: true, targets };
    await assert.rejects(Targets.wallPrepareEntries([file, ref]), /核对失败/);
  }
  result = { ok: true, targets: [verified, ref] };
  assert.equal(await Targets.wallPrepareEntries([file, ref]), result.targets);
  assert.deepEqual(requests.at(-1).entry_ids, ids);
  assert.equal(requests.at(-1).targets[0].mtime_ns, file.mtime_ns);
  assert.equal(requests.at(-1).targets[1].revision, ref.revision);

  const tick = () => new Promise(r => setImmediate(r));
  WFA.visible = [file, ref];
  click(root, 'wallBatchAction', 'group');
  await tick();
  assert.equal(WFA.groupSession.state, 'ready');
  assert.equal(lastFocus, 'wf-selection-btn');
  click(modal, 'wallGroupCancel');
  assert.equal(WFA.groupSession, null);
  WFA.results = [file, ref];
  WFA.visible = [file];
  click(root, 'wallGroupFiltered');
  await tick();
  assert.equal(WFA.groupSession.state, 'ready');
  assert.equal(lastFocus, 'wf-tools-btn');
  click(modal, 'wallGroupCancel');
  assert.equal(WFA.groupSession, null);
}

main().then(() => console.log('NODE OK')).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
