'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const els = new Map();
function $(sel) {
  if (sel === '#lib-filters' || sel.startsWith('#lib-result ')) return null;
  if (!els.has(sel)) {
    const listeners = {};
    els.set(sel, {
      value: '', innerHTML: '', dataset: {}, _lastItems: [],
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {}, scrollIntoView() {}, querySelector: () => null,
      addEventListener(type, fn) {
        assert.ok(!listeners[type], '重复绑定 ' + sel + ' ' + type);
        listeners[type] = fn;
      },
      fire(type, attrs = {}) { return listeners[type]({ target: this, ...attrs }); },
    });
  }
  return els.get(sel);
}
const list = $('#list'), images = $('#images');
list.dataset.view = 'list';
images.dataset.view = 'image';
function $$(sel) {
  if (sel === '#lib-view-toggle .view-btn') return [list];
  if (sel === '#lib-data-toggle .view-btn') return [images];
  return [];
}
const window = { scrollY: 33 };
const document = { addEventListener() {} };
const src = fs.readFileSync(path.join(__dirname, '../../web/static/library/library-view.js'), 'utf8');
vm.runInNewContext(src, { window, document, setTimeout, clearTimeout });
const loads = [], requests = [];
let clears = 0;
const view = window.VixiqLibraryView.create({
  $, $$, esc: String, esq: String, sourceLabel: String,
  hiddenSourceSet: () => new Set(), customSources: () => [],
  toast() {}, switchTab() {}, attachInputClear() {}, decorateCartButtons() {},
  clearSelection() { clears++; },
  loadLibrary: async opts => loads.push(opts),
  getPageInfo: () => ({ page: 4, total: 30 }),
  renderLibraryInner: () => 'list',
  api: url => new Promise(resolve => requests.push({ url, resolve })),
});

async function main() {
  view.bind();
  view.bind();
  const state = view.getState;
  assert.equal(state().libView, 'grid');
  assert.equal(state().libDataView, 'artwork');
  assert.equal(state().libFilters.r18, '0');
  list.fire('click');
  assert.equal(state().libView, 'list');
  assert.equal(loads.length, 0);
  assert.equal(clears, 0);
  $('#lib-f-order').fire('click');
  assert.equal(state().libFilters.order, 'asc');
  $('#lib-f-ai').value = '2';
  $('#lib-f-ai').fire('change');
  assert.equal(state().libFilters.ai, '2');
  const search = $('#lib-search-input');
  search.value = '星空';
  state().libFilters.tag = '海报';
  await view.libOnlyThisWork('10');
  assert.equal(state().libOnlyAid, '10');
  assert.equal(state().libDataView, 'image');
  assert.equal(state().libView, 'grid');
  search.value = '临时';
  await view.libOnlyThisWork('20');
  assert.equal(state().libOnlyAid, '20');
  await view.libOnlyClear();
  assert.equal(state().libOnlyAid, null);
  assert.equal(state().libView, 'list');
  assert.equal(state().libDataView, 'artwork');
  assert.equal(state().libFilters.tag, '海报');
  assert.equal(search.value, '星空');
  assert.equal(loads.at(-1).page, 4);
  assert.equal(clears, 3);
  images.fire('click');
  images.fire('click');
  assert.equal(clears, 4);
  view.libFilterByAuthors(['12', '12', '34']);
  assert.deepEqual([...state().libFilters.authors], ['12', '34']);
  assert.equal(state().libDataView, 'artwork');
  view.libFilterByAuthor('67', '作者');
  assert.equal(state().libFilters.author, '67');
  assert.deepEqual([...state().libFilters.authors], []);
  assert.equal(search.value, '');
  assert.equal(state().libFilters.tag, '');
  $('#lib-recent-btn').fire('click');
  assert.equal(state().libFilters.order, 'desc');
  assert.equal(state().libFilters.r18, '0');
  assert.equal(state().libFilters.author, '');

  // 候选旧请求后到，编辑器仍持有同一份最新候选。
  const ref = view.facetData;
  const old = view.loadLibFacets(), fresh = view.loadLibFacets();
  requests[2].resolve({ authors: [{ author_id: '7', name: '新作者' }] });
  requests[3].resolve({ items: [{ category_id: 'a', name: '新分类' }] });
  await fresh;
  requests[0].resolve({ authors: [] });
  requests[1].resolve({ items: [] });
  await old;
  assert.equal(view.facetData, ref);
  assert.equal(ref.authors[0].author_id, '7');
  assert.match($('#lib-f-tagcat').innerHTML, /新分类/);
}
process.exitCode = 1;
main().then(() => { console.log('NODE OK'); process.exitCode = 0; }, console.error);
