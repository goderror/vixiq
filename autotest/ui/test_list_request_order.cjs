// 用真实加载函数与可控的请求顺序验证翻页，避免依赖网络延迟。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../web/static/authors/author-management.js'), 'utf8')
  .replace(/^    /gm, '');
const catalogSource = fs.readFileSync(path.join(__dirname, '../../web/static/library/library-catalog.js'), 'utf8');
const declarations = source.match(/^let\s+authorsReqSeq\s*=\s*0\s*;/gm) || [];

// 真实切片：作者加载函数取自 author-management.js。
function loader(name) {
  const start = source.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `未找到 ${name}`);
  const end = source.indexOf('\n}', start);
  assert.ok(end > start, `未找到 ${name} 的结束位置`);
  return new vm.Script([...declarations, source.slice(start, end + 2), name].join('\n'), { filename: name });
}

// 真实加载 library-catalog.js，并调用其 IIFE 暴露的工厂。
function loadLibraryCatalog(deps) {
  const sandbox = { window: { scrollY: 0, scrollTo() {} }, JSON, Set, Map, encodeURIComponent, URLSearchParams };
  vm.runInNewContext(catalogSource, sandbox, { filename: 'library/library-catalog.js' });
  assert.equal(typeof sandbox.window.VixiqLibraryCatalog?.create, 'function', '未暴露 create 工厂');
  return sandbox.window.VixiqLibraryCatalog.create(deps);
}

function makePage(kind, silent) {
  const requests = [], toasts = [], rendered = [], pagers = [];
  const elements = new Map();
  function $(selector) {
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: '', innerHTML: 'existing', dataset: {},
        querySelector: () => silent ? {} : null,
        scrollIntoView() {},
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener() {},
      });
    }
    return elements.get(selector);
  }
  const result = $(`#${kind}-result`);
  function render(items) {
    rendered.push(items[0].id);
    if (kind === 'authors') result.innerHTML = items[0].id;
    return items[0].id;
  }
  const env = {
    $, URLSearchParams, document: { querySelector: $ }, window: { scrollY: 123, scrollTo() {} },
    api: url => new Promise((resolve, reject) => requests.push({ url, resolve, reject })),
    toast: message => toasts.push(message),
    [kind + 'Page']: 1, [kind + 'Pages']: 8, [kind + 'Total']: 160,
  };
  let load;
  if (kind === 'authors') {
    Object.assign(env, {
    AUTHORS_PAGE_SIZE: 20, authorsSort: 'name', authorsOrder: 'asc',
    authorsSyncSortUI() {}, authorsSyncFiltersUI() {},
    renderAuthors: render, renderAuthorsPagers: () => pagers.push(env.authorsPage),
    });
    load = loader('loadAuthors').runInNewContext(env);
  } else {
    Object.defineProperty($('#lib-pager-bottom'), 'innerHTML', {
      set(html) { pagers.push(Number(html.match(/class="lib-page-input"[^>]*value="(\d+)"/)[1])); },
    });
    const state = () => ({
      libView: 'grid', libDataView: 'artwork', libOnlyAid: null, safemode: false,
      libFilters: { q: '', type: '', status: '', source: '', r18: '', ai: '', author: '', authors: [], tag: '', tagCategory: '', missing: false, missingMode: '', sort: '', order: '' },
    });
    const catalog = loadLibraryCatalog({
      $, api: env.api, toast: env.toast, fmtSize: v => String(v),
      getState: state, pageSize: 20,
      renderWorksList: render, renderWorksGrid: render,
      renderImageList: render, renderImageGrid: render,
      decorateCartButtons() {}, syncLibSelUI() {},
    });
    load = catalog.loadLibrary;
    env.catalog = catalog;
  }
  function go(page) {
    if (kind === 'lib') return load({ page });
    env[kind + 'Page'] = page;
    return load({ resetPage: false });
  }
  return { env, go, requests, result, rendered, pagers, toasts, catalog: env.catalog };
}

function response(id, total) {
  return { items: [{ id, artwork_id: id, key: 'raw' }], total, counts: { images: total, artworks: total } };
}

async function checkOrder(kind, page, oldFails) {
  const { env, go, requests, result, rendered, pagers, toasts } = page;
  const old = go(2);
  const current = go(3);
  const offsets = requests.map(r => new URL(r.url, 'https://test.invalid').searchParams.get('offset'));
  assert.deepEqual(offsets, ['20', '40']);
  function checkCurrent() {
    assert.equal(result.innerHTML, 'new');
    if (kind === 'lib') {
      assert.deepEqual(rendered, ['new']);
      const info = page.catalog.getPageInfo();
      assert.equal(info.page, 3);
      assert.equal(info.total, 80);
      assert.equal(info.pages, 4);
      assert.deepEqual({ ...info.counts }, { images: 80, artworks: 80 });
      // 返回副本
      info.page = 99; info.total = 99;
      assert.equal(page.catalog.getPageInfo().page, 3);
      assert.equal(page.catalog.getPageInfo().total, 80);
      const item = result._lastItems[0];
      assert.equal(item.id, 'new');
      assert.ok('_key' in item, '期望工厂为条目补充 _key');
      const rawItems = result._lastItems.map(({ _key, ...rest }) => rest);
      assert.equal(result._libSig, 'sm0|artwork|grid|' + JSON.stringify(rawItems));
      assert.ok(result._libSig.includes('"artwork_id"'));
    } else {
      assert.deepEqual(rendered, ['new']);
      assert.equal(env[kind + 'Page'], 3);
      assert.equal(env[kind + 'Total'], 80);
      assert.equal(env[kind + 'Pages'], 4);
    }
    assert.deepEqual(pagers, [3]);
    assert.deepEqual(toasts, []);
  }
  requests[1].resolve(response('new', 80));
  await current;
  checkCurrent();
  if (oldFails) requests[0].reject(new Error('stale'));
  else requests[0].resolve(response('old', 100));
  await old;
  checkCurrent();
}

async function checkCurrentFailure({ go, requests, result, toasts }, silent) {
  const current = go(2);
  assert.equal(requests.length, 1);
  requests[0].reject(new Error('current-failure'));
  await current;
  if (silent) {
    assert.equal(result.innerHTML, 'existing');
    assert.equal(toasts.length, 1);
    assert.match(toasts[0], /current-failure/);
  } else {
    assert.match(result.innerHTML, /加载失败/);
  }
}

// 分页按钮、页码输入与监听次数另见 test_library_catalog.cjs。

async function main() {
  const failures = [];
  for (const [kind, name] of [['authors', 'loadAuthors'], ['lib', 'VixiqLibraryCatalog.loadLibrary']]) {
    for (const silent of [false, true]) {
      for (const scenario of ['old-success', 'old-failure', 'current-failure']) {
        try {
          const page = makePage(kind, silent);
          if (scenario === 'current-failure') await checkCurrentFailure(page, silent);
          else await checkOrder(kind, page, scenario === 'old-failure');
        } catch (error) {
          failures.push(`[${name} / silent=${silent} / ${scenario}] ${error.message}`);
        }
      }
    }
  }
  assert.equal(failures.length, 0, failures.join('\n'));
  console.log('NODE OK');
  process.exitCode = 0;
}

process.exitCode = 1;
main().catch(error => console.error(error));
