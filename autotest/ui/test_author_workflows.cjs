// 只运行页面工厂，用可控响应模拟作者与账号切换。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const noop = () => {};
function create(name, deps) {
  const events = {}, window = {};
  const document = { querySelectorAll: () => [], addEventListener(k, fn) {
    assert.ok(!events[k], '重复绑定 ' + k);
    events[k] = fn;
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../web/static/authors/author-' +
    name.toLowerCase() + '.js'), 'utf8'), { document, window, confirm: () => true });
  const module = window['VixiqAuthor' + name].create({
    esc: String, toast: noop, apiErr: r => r.error, authorStatusTag: noop,
    sourceLabel: String, authorFollowHtml: noop, opModalSeq: () => 0, ...deps,
  });
  module.bind();
  module.bind();
  return { ...module, click: dataset => events.click({ target: { closest: () => ({ dataset }) } }) };
}

async function checkDetails() {
  const requests = [], titles = [];
  const api = () => new Promise(resolve => requests.push(resolve));
  const detail = create('Detail', { api, openLibModal: title => titles.push(title) });
  const a = detail.showAuthorDetail('11'), b = detail.editAuthor('22');
  requests[1]({ items: [{ author_id: '22', name: 'new' }] });
  await b;
  requests[0]({ items: [{ author_id: '11', name: 'old' }] });
  await a;
  assert.deepEqual(titles, ['编辑作者 · new']);
  let box;
  const rc = create('Reconcile', { api, $: k => k === '#rc-body' ? box : null,
    openLibModal() { box = { querySelectorAll: () => [] }; } });
  const first = rc.openReconcile('11'), second = rc.openReconcile('22');
  requests[3]({ author: { name: 'new' } });
  await second;
  assert.match(box.innerHTML, /new/);
  const current = box.innerHTML;
  requests[2]({ author: { name: 'old' } });
  await first;
  assert.equal(box.innerHTML, current);
}

async function checkFollow() {
  let finish;
  const follow = create('Follow', { api: () => new Promise(r => { finish = r; }) });
  follow.authorsOnAccountChanged('first');
  const button = { dataset: { followAid: '44' }, classList: { toggle: noop }, textContent: '' };
  const pending = follow.hydrateFollowButtons({ querySelectorAll: () => [button] }, true);
  follow.authorsOnAccountChanged('second');
  finish({ ok: true, followed: true });
  await pending;
  assert.equal(button.textContent, '');
  assert.match(follow.authorFollowHtml('local_A'), /disabled/);
  assert.match(follow.authorFollowHtml('44'), /is-querying/);
}

async function checkBatchSwitch() {
  const posts = [];
  const follow = create('Follow', {
    authorsSelectedIds: () => ['11', '22'],
    runWithProgress: async spec => {
      const result = await spec.request.run({ report: noop });
      assert.equal(result.notRun, 1);
      spec.onDone(result);
    },
    api: async (url, opts) => {
      if (!opts) return { ok: true, followed: false };
      posts.push(JSON.parse(opts.body).author_id);
      follow.authorsOnAccountChanged('B');
      return { ok: true, followed: true };
    },
  });
  follow.authorsOnAccountChanged('A');
  await follow.authorsBatchFollow(true);
  assert.deepEqual(posts, ['11']);
  assert.match(follow.authorFollowHtml('11'), /is-querying/);
}

async function checkWorks() {
  let scope = 'artwork';
  const input = { value: 'query' }, calls = [];
  const searchCache = { artwork: { q: 'query', res: { works_offset: 24 } },
    author: { res: { author: { author_id: '88' }, works_offset: 0 } } };
  const works = create('Works', { $: () => input, $$: () => [], getCached: () => searchCache[scope], switchTab: noop,
    getScope: () => scope, setScope: v => { scope = v; }, doSearch: (q, opts) => calls.push([q, opts?.offset]),
    splitAiWorks: items => [items, 0], renderWorksGrid: () => 'works', aiHiddenHint: () => '' });
  works.click({ awAction: 'openAuthorDetail', id: '88' });
  assert.equal(scope, 'author');
  const html = works.renderAuthorWorks({ works: [{}], author: { author_id:'88', name:'A', works_total:90 } });
  assert.match(html, /backToKeywordResults/);
  assert.match(html, /authorWorksPage/);
  assert.doesNotMatch(html, /onclick=/);
  await works.click({ awAction: 'authorWorksPage', page: '1' });
  await works.click({ awAction: 'backToKeywordResults' });
  assert.equal(scope, 'artwork');
  assert.deepEqual(calls, [['88', undefined], ['88', 60], ['query', 24]]);
  assert.doesNotMatch(works.renderAuthorWorks({ works: [] }), /backToKeywordResults/);
}

checkDetails().then(checkFollow).then(checkBatchSwitch).then(checkWorks).then(() => console.log('NODE OK')).catch(e => {
  console.error(e);
  process.exitCode = 1;
});
