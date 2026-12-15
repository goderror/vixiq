// 使用真实工厂、内存存储和手动返回的请求，不访问账号、数据库或文件目录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const noop = () => {};
const nodes = new Map();
function $(selector) {
  if (!nodes.has(selector)) {
    const handlers = {};
    nodes.set(selector, {
      handlers, dataset: {}, style: {}, classList: { toggle: noop },
      addEventListener(k, fn) {
        assert.ok(!handlers[k], selector + ' 重复绑定 ' + k);
        handlers[k] = fn;
      },
    });
  }
  return nodes.get(selector);
}
const storage = new Map();
const window = {};
const context = vm.createContext({
  window, URLSearchParams, setTimeout, clearTimeout,
  localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
});
for (const file of ['source-sites', 'tag-apply', 'tag-manager']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web/static/library/' + file + '.js'), 'utf8'), context);
}
const requests = [];
const api = (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject }));
const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('"', '&quot;');
const sites = window.VixiqSourceSites.create({
  $, esc, getFacetData: () => ({ sources: [] }), openSrcModal: noop,
  closeSrcModal: noop, rebuildSourceFilters: noop,
});
sites.bind();
sites.bind();
storage.set('custom_sources', '{}');
assert.equal(sites.customSources().length, 0);
storage.set('custom_sources', JSON.stringify(['a"&amp;', 'test']));
assert.match(sites.sourceOptions(''), /a&quot;&amp;amp;/);
const sourceAction = (sourceAction, sourceKey) => $('#src-modal-body').handlers.click({
  target: { closest: () => ({ dataset: { sourceAction, sourceKey } }) },
});
sourceAction('toggle', 'pixiv');
assert.doesNotMatch(sites.sourceOptions(''), /value="pixiv"/);
assert.match(sites.sourceOptions('pixiv'), /value="pixiv" selected/);
sourceAction('delete', 'a"&amp;');
assert.deepEqual(JSON.parse(storage.get('custom_sources')), ['test']);

async function testList() {
  const tags = window.VixiqTagManager.create({
    $, api, esc, openLibModal: noop, createApply: window.VixiqTagApply.create,
  });
  tags.bind();
  tags.bind();
  const first = tags.openTagCategoryManager();
  const second = tags.openTagCategoryManager();
  const page = tag_name => ({ ok: true, items: [{ tag_id: 1, tag_name }], total: 1 });
  requests.pop().resolve(page('新标签'));
  await second;
  requests.shift().resolve(page('旧标签'));
  await first;
  assert.match($('#tagws-items').innerHTML, /新标签/);
  assert.doesNotMatch($('#tagws-items').innerHTML, /旧标签/);
}
async function testApply() {
  const cid = 'photos';
  const state = {
    cats: [{ category_id: cid, name: '图片', status: 'active', dir_name: 'img' }],
    folderDraft: { photos: 'changed' },
  };
  let job;
  const apply = window.VixiqTagApply.create({
    $, api, TAGWS: state, tagwsStatus: noop, tagwsRenderSettings: noop,
    loadLibrary: noop, loadStats: noop, runWithProgress: options => { job = options; },
  });
  await apply.tagwsApplyPreview(cid);
  assert.equal(requests.length, 0, '未保存目录禁止预览');
  state.folderDraft = {};
  const old = apply.tagwsApplyPreview(cid);
  const latest = apply.tagwsApplyPreview(cid);
  const file = { page_num: 0, from: 'a', to: 'b', size: 2, mtime_ns: 123, md5: 'mock' };
  const items = ['move', 'conflict', 'move'].map((status, i) => ({
    artwork_id: String(i), status, files: [file], target: 'img', winner_category_id: cid,
  }));
  requests.pop().resolve({ ok: true, items });
  await latest;
  requests.shift().resolve({ ok: true, items: [] });
  await old;
  assert.deepEqual([...state.apply.selected], ['0', '2']);
  state.apply.selected.delete('2');
  state.apply.selected.add('1');
  await apply.tagwsApplyRun();
  const start = job.task.start();
  const request = requests.shift();
  assert.equal(request.url, '/api/tags/categories/photos/apply/job');
  const payload = JSON.parse(request.options.body);
  assert.deepEqual(payload.artwork_ids, ['0']);
  assert.equal(payload.expected.length, 1);
  assert.deepEqual(payload.expected[0].files, [file]);
  request.resolve({ status: 'ok', job_id: '123' });
  await start;
  assert.equal(job.task.idOf(), '123');
  state.apply = { cid, phase: 'preview' };
  job.onDone({});
  assert.equal(state.apply.phase, 'preview', '旧任务不得覆盖同一分类的新预览');
}
(async () => {
  await testList();
  await testApply();
  assert.equal(requests.length, 0);
  console.log('NODE OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
