// 真实模块配合可控的模拟请求、视口和图片回调，不访问外部站点。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const noop = () => {};
function factory(file, globals = {}) {
  const window = {};
  const source = fs.readFileSync(path.join(__dirname, '../../web/static/search', file + '.js'), 'utf8');
  vm.runInNewContext(source, { window, ...globals }, { filename: file });
  return Object.values(window)[0].create;
}
function element(dataset = {}) {
  const handlers = {};
  return { dataset, classList: { toggle: noop }, scrollIntoView: noop, innerHTML: '',
    addEventListener(k, fn) { (handlers[k] ||= []).push(fn); },
    fire(k, event = {}) { return Promise.all(handlers[k].map(fn => fn(event))); } };
}
async function searchCases() {
  const nodes = {}, requests = [];
  const $ = id => nodes[id] ||= element();
  const kinds = ['ranking', 'discovery'].map(kind => element({ kind }));
  const scopes = ['artwork', 'author'].map(scope => element({ scope }));
  const common = {
    $, $$: id => id === '.feed-kind' ? kinds : scopes, esc: String, toast: noop,
    api: url => new Promise((resolve, reject) => requests.push({ resolve, reject, url })),
    netThumbReset: noop, netThumbAttach: noop, isTabActive: () => true,
    attachInputClear: noop, authorWorks: { clearBack: noop }, decorateCartButtons: noop,
    hydrateFollowButtons: noop, renderWorksGrid(items, gallery, lazy) {
      assert.equal(gallery, false);
      assert.equal(lazy, true);
      return items.map(x => x.title).join(',');
    },
  };
  const feed = factory('search-feed')({ ...common, getHideAi: () => search.getHideAi(),
    splitAiWorks: items => search.splitAiWorks(items), aiHiddenHint: n => search.aiHiddenHint(n) });
  const search = factory('online-search')({ ...common, feed, renderSearch: (...args) => results.renderSearch(...args) });
  const results = factory('search-results')({ ...common, ...search });
  for (const module of [search, feed, results]) { module.bind(); module.bind(); }
  const body = $('#search-feed-body'), box = $('#search-result');
  const ranking = feed.start(), discovery = kinds[1].fire('click');
  assert.equal(requests.length, 2);
  requests[1].resolve({ kind: 'discovery', works: [{ title: '推荐B' }] });
  await discovery;
  requests[0].reject(new Error('旧错误'));
  await ranking;
  assert.match(body.innerHTML, /推荐B/);
  const old = search.doSearch('旧词');
  await search.doSearch('');
  requests[2].resolve({ type: 'keyword_works', works: [{ title: '过期作品' }] });
  await old;
  assert.doesNotMatch(box.innerHTML, /过期作品/);
  assert.match(body.innerHTML, /推荐B/);
  const first = search.doSearch('A'), second = search.doSearch('B');
  requests[4].resolve({ type: 'keyword_works', works: Array.from({ length: 24 },
    (_, i) => ({ title: '作品' + i, ai_type: i === 0 ? 2 : 1 })) });
  await second;
  requests[3].reject(new Error('过期失败'));
  await first;
  assert.match(box.innerHTML, /作品1/);
  assert.doesNotMatch(box.innerHTML, /作品0|过期失败/);
  assert.match(box.innerHTML, /data-search-page="1"/);
  await $('#search-hide-ai').fire('click');
  assert.match(box.innerHTML, /作品0/);
  assert.equal(requests.length, 5);
  $('#search-input').value = '另一个输入';
  const next = box.fire('click', { target: { closest: q => q === '[data-search-page]' ? { dataset: { searchPage: '1' } } : null } });
  assert.match(requests[5].url, /q=B&scope=artwork&offset=24/);
  requests[5].resolve({ type: 'keyword_works', works: [], works_offset: 24 });
  await next;
  assert.match(box.innerHTML, /上一批/);
  const stale = search.doSearch('切页前');
  await scopes[1].fire('click');
  await scopes[0].fire('click');
  requests[6].resolve({ type: 'keyword_works', works: [{ title: '迟到' }] });
  await stale;
  assert.doesNotMatch(box.innerHTML, /迟到|正在查询/);
  await search.doSearch('');
  const plain = kinds[0].fire('click');
  assert.ok(requests[7].url.includes('hide_ai=0'));
  requests[7].resolve({ kind: 'ranking', works: [{ title: '未标注' }] });
  await plain;
  const marked = $('#search-hide-ai').fire('click');
  assert.ok(requests[8].url.includes('hide_ai=1'));
  requests[8].resolve({ kind: 'ranking', works: [{ title: '标注AI', ai_type: 2 }] });
  await marked;
  assert.doesNotMatch(body.innerHTML, /标注AI/);
  assert.match(body.innerHTML, /已隐藏/);
}
function thumbCases() {
  let safe = true, notify;
  const main = { clientWidth: 900, getBoundingClientRect: () => ({ top: 0, bottom: 500 }) };
  class Observer {
    constructor(callback) { notify = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const thumbs = factory('search-thumbs', { document: { querySelector: () => main }, IntersectionObserver: Observer })({
    getSafemode: () => safe, R18_MASK_SVG: 'data:mask', imgSrc: url => url, isTabActive: () => true,
  });
  assert.equal(thumbs.netThumbSrc({ image_urls: ['unknown'] }), 'data:mask');
  assert.equal(thumbs.netThumbSrc({ is_r18: 1, image_urls: ['private'] }), 'data:mask');
  assert.equal(thumbs.netThumbSrc({ is_r18: 0, image_urls: ['ok'] }), 'ok');
  const image = top => ({ dataset: { netEpoch: String(thumbs.getNetEpoch()), netSrc: '/thumb' },
    isConnected: true, getBoundingClientRect: () => ({ top, bottom: top + 100 }),
    setAttribute: noop, getAttribute() { return this.src; } });
  const first = image(0), second = image(200), far = image(2000);
  const box = { querySelectorAll: () => [first, second, far], contains: () => true };
  thumbs.netThumbAttach(box);
  assert.equal(first.src, '/thumb');
  assert.equal(far.src, undefined);
  thumbs.netThumbError(first);
  assert.equal(first.src, '/thumb?vixiq_retry=1');
  thumbs.netThumbError(first);
  assert.equal(first.src, thumbs.NET_THUMB_PLACEHOLDER);
  second.dataset.netR18 = '1';
  thumbs.netThumbError(second);
  assert.equal(second.src, 'data:mask');
  notify([{ target: far, isIntersecting: true }]);
  assert.equal(far.src, '/thumb');
  const late = image(3000);
  thumbs.netThumbReset();
  notify([{ target: late, isIntersecting: true }]);
  assert.equal(late.src, undefined);
  thumbs.netThumbError(far);
  assert.equal(far.src, '/thumb');
}
thumbCases();
searchCases().then(() => console.log('NODE OK')).catch(e => { console.error(e); process.exitCode = 1; });
