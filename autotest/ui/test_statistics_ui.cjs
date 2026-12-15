'use strict';
// 统计页 UI 自动化: 用 vm 加载真实 statistics.js, 假 DOM + 假接口
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', '..', 'web', 'static', 'library/statistics.js');

function makeEl(id) {
  const el = {
    id,
    innerHTML: '',
    textContent: '',
    hidden: false,
    dataset: {},
    attrs: {},
    children: [],
    listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    contains(node) { return node === el || node._root === el; },
  };
  return el;
}

function run() {
  const ids = ['tab-stats', 'stats-tags-toggle', 'stats-cards', 'stats-trend-note',
    'stats-monthly', 'stats-top-authors', 'stats-source', 'stats-status', 'stats-type',
    'stats-r18', 'stats-page-count', 'stats-size', 'stats-author-works', 'stats-bookmark',
    'stats-tags', 'stats-refresh-line'];
  const els = {};
  for (const id of ids) els[id] = makeEl(id);
  const $ = (sel) => (sel.startsWith('#') ? els[sel.slice(1)] || null : null);

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const jumps = [];
  const apiCalls = [];
  let failApi = false;
  const api = async (url) => {
    apiCalls.push(url);
    if (failApi) throw new Error('boom');
    if (url === '/api/library/stats') {
      return {
        total_artworks: 1234, total_pages: 5678, total_authors: 42,
        disk_size_bytes: 1024 * 1024 * 3, trashed_artworks: 2,
        top_authors: [
          { author_id: 7, name: '画师<b>A</b>', count: 9 },
          { author_id: null, name: '', count: 3 },
        ],
      };
    }
    if (url === '/api/library/breakdown') {
      return {
        source_dist: [{ source: 'pixiv', count: 10 }, { source: 'weird&<>', count: 5 }],
        status_dist: [{ status: 'alive', count: 4 }, { status: 'gone', count: 1 }, { status: 'unknown', count: 6 }],
        type_dist: [{ type: 0, count: 8 }, { type: 2, count: 2 }],
        r18_dist: [{ r18: 1, count: 3 }, { r18: 0, count: 7 }],
        monthly_dist: [],
        page_count_dist: [{ label: '1 页', count: 5 }],
        size_dist: [{ label: '1-5 MB', count: 5 }],
        author_works_dist: [{ label: '1 张', count: 5 }],
        bookmark_dist: [{ label: '1-99', count: 5 }],
        tag_dist: Array.from({ length: 30 }, (_, i) => ({ tag: `tag${i}<x>`, count: 30 - i })),
      };
    }
    throw new Error('unexpected ' + url);
  };

  const fmtSize = (b) => `${(Number(b || 0) / 1048576).toFixed(1)} MB`;
  const sandbox = { window: {}, document: {}, console };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC });
  assert.ok(sandbox.window.VixiqStatistics && sandbox.window.VixiqStatistics.create,
    'statistics.js 应导出 window.VixiqStatistics.create');

  const page = sandbox.window.VixiqStatistics.create({
    $, esc, api, fmtSize,
    SOURCE_LABELS: { pixiv: 'Pixiv' },
    statsJumpToLibrary: (kind, value) => jumps.push([kind, value]),
  });

  const clickPage = (kind, value) => {
    const target = {
      closest: (sel) => (sel === '[data-stats-kind]' && kind
        ? { _root: els['tab-stats'], dataset: { statsKind: kind, statsValue: value } } : null),
    };
    const handlers = els['tab-stats'].listeners.click || [];
    for (const h of handlers) h({ target });
  };

  return (async () => {
    // 1. bind 重入无重复
    page.bind();
    page.bind();
    page.bind();
    assert.strictEqual((els['stats-tags-toggle'].listeners.click || []).length, 1, 'toggle 只应绑一次');
    assert.strictEqual((els['tab-stats'].listeners.click || []).length, 1, '委托只应绑一次');

    // 2. 通过模拟接口加载统计数据
    await page.loadStatsPage();
    assert.deepStrictEqual(apiCalls, ['/api/library/stats', '/api/library/breakdown']);
    assert.ok(els['stats-cards'].innerHTML.includes('stat-works'), '卡片应渲染');
    assert.ok(els['stats-source'].innerHTML.includes('data-stats-kind="source"'), '来源分布应可点');
    assert.ok(els['stats-source'].innerHTML.includes('data-stats-kind="source"')
      && els['stats-source'].innerHTML.includes('Pixiv'), '来源标签走 SOURCE_LABELS');
    assert.ok(els['stats-author-works'].innerHTML.includes('is-static'), '无 kind 的分布条应静态');
    assert.ok(els['stats-status'].innerHTML.includes('data-stats-value="alive"'), 'alive 可点');
    assert.ok(!els['stats-status'].innerHTML.includes('data-stats-value="unknown"'), 'unknown 应被 skipValues 跳过');
    assert.ok(els['stats-status'].innerHTML.includes('已注销') && els['stats-status'].innerHTML.includes('活跃中'), '状态文案');
    assert.ok(els['stats-r18'].innerHTML.includes('R18') && els['stats-r18'].innerHTML.includes('非 R18'), 'R18 文案');
    assert.ok(els['stats-type'].innerHTML.includes('动图') && els['stats-type'].innerHTML.includes('插画'), '类型文案');
    assert.ok(els['stats-monthly'].innerHTML.includes('st-col'), '月度柱状图补零');
    assert.ok(els['stats-top-authors'].innerHTML.includes('data-stats-value="7"'), '有 author_id 应成按钮');
    assert.ok(els['stats-top-authors'].innerHTML.includes('is-static'), '未署名条目应静态');
    assert.ok(els['stats-refresh-line'].textContent.includes('回收站 2 部'), '刷新行含回收站数');

    // 3. 转义: 画师名与来源值
    assert.ok(!els['stats-top-authors'].innerHTML.includes('<b>'), '画师名不应注入');
    assert.ok(els['stats-source'].innerHTML.includes('weird&amp;&lt;&gt;'), '来源值应转义');
    assert.ok(els['stats-top-authors'].innerHTML.includes('画师&lt;b&gt;A&lt;/b&gt;'), '作者名应转义');
    assert.ok(els['stats-top-authors'].innerHTML.includes('未署名'), '空名回落未署名');
    assert.ok(els['stats-tags'].innerHTML.includes('tag0&lt;x&gt;'), '标签应转义');

    // 4. 点击跳转按来源 / 作者 / 标签
    clickPage('source', 'pixiv');
    clickPage('author', '7');
    clickPage('tag', 'tag0<x>');
    assert.deepStrictEqual(jumps, [['source', 'pixiv'], ['author', '7'], ['tag', 'tag0<x>']]);
    clickPage(null, null);
    assert.strictEqual(jumps.length, 3, '无 data-stats-kind 不应跳转');

    // 5. 标签云展开/收起
    const countChips = () => (els['stats-tags'].innerHTML.match(/stats-tag-chip/g) || []).length;
    assert.strictEqual(countChips(), 24, '默认展示前 24 个');
    assert.strictEqual(els['stats-tags-toggle'].hidden, false, '超过 24 应显示展开按钮');
    assert.ok(els['stats-tags-toggle'].textContent.includes('展开全部（30）'));
    for (const h of els['stats-tags-toggle'].listeners.click) h();
    assert.strictEqual(countChips(), 30, '展开后全量');
    assert.strictEqual(els['stats-tags-toggle'].textContent, '收起');
    assert.strictEqual(els['stats-tags-toggle'].getAttribute('aria-expanded'), 'true');
    for (const h of els['stats-tags-toggle'].listeners.click) h();
    assert.strictEqual(countChips(), 24, '再次点击收起');

    // 6. authorStatusTag
    const alive = page.authorStatusTag('alive');
    assert.ok(alive.includes('class="tag auth-status alive"') && alive.includes('活跃中'), 'alive 标签');
    assert.ok(page.authorStatusTag('gone').includes('class="tag auth-status gone"')
      && page.authorStatusTag('gone').includes('已注销'), 'gone 标签');
    assert.ok(page.authorStatusTag(undefined).includes('未知'), 'undefined 回落未知');
    const weird = page.authorStatusTag('<img src=x>');
    assert.ok(weird.includes('未联网核对过'), '未知状态应给默认提示');
    assert.ok(!weird.includes('<img'), '未知状态值不应注入标签');
    assert.ok(weird.includes('&lt;img src=x&gt;'), '未知状态值应转义');

    // 7. 失败反馈
    failApi = true;
    await page.loadStatsPage();
    assert.ok(els['stats-cards'].innerHTML.includes('统计读取失败'), '失败应提示');
    assert.strictEqual(els['stats-refresh-line'].textContent, '', '失败应清空刷新行');

    // 8. 并发: 旧请求成功/失败迟到都不能覆盖最新卡片与标签
    const deferred = () => {
      let resolve; let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const makeStats = (n) => ({
      total_artworks: n, total_pages: n * 10, total_authors: n, disk_size_bytes: 1048576 * n, trashed_artworks: 0,
      top_authors: [],
    });
    const makeBreakdown = (tag) => ({
      source_dist: [], status_dist: [], type_dist: [], r18_dist: [], monthly_dist: [], page_count_dist: [],
      size_dist: [], author_works_dist: [], bookmark_dist: [], tag_dist: [{ tag, count: 1 }],
    });
    const makePage = () => {
      const s = []; const b = [];
      const p = sandbox.window.VixiqStatistics.create({
        $, esc, fmtSize, SOURCE_LABELS: {},
        api: (url) => { const d = deferred(); (url === '/api/library/stats' ? s : b).push(d); return d.promise; },
        statsJumpToLibrary: () => { throw new Error('不应跳转'); },
      });
      return { p, s, b };
    };
    for (const mode of ['success', 'failure']) {
      const { p, s, b } = makePage();
      const oldRun = p.loadStatsPage();
      const newRun = p.loadStatsPage();
      assert.strictEqual(s.length, 2, '两次请求都应发出');
      assert.strictEqual(b.length, 2, '两次请求都应发出');
      s[1].resolve(makeStats(2222)); b[1].resolve(makeBreakdown('newtag'));
      await newRun;
      assert.ok(els['stats-cards'].innerHTML.includes('2,222'), '新卡片应生效');
      assert.ok(els['stats-tags'].innerHTML.includes('newtag'), '新标签应生效');
      if (mode === 'success') {
        s[0].resolve(makeStats(1111)); b[0].resolve(makeBreakdown('oldtag'));
      } else {
        b[0].resolve(makeBreakdown('oldtag')); s[0].reject(new Error('旧失败'));
      }
      await oldRun;
      assert.ok(els['stats-cards'].innerHTML.includes('2,222'), `旧响应(${mode})不应覆盖新卡片`);
      assert.ok(!els['stats-cards'].innerHTML.includes('1,111'), `旧数据(${mode})不应出现`);
      assert.ok(!els['stats-cards'].innerHTML.includes('统计读取失败'), `旧错误(${mode})不应覆盖`);
      assert.ok(els['stats-tags'].innerHTML.includes('newtag') && !els['stats-tags'].innerHTML.includes('oldtag'), `旧标签(${mode})不应覆盖`);
    }
    {
      // 中间失败迟到, 最新成功生效
      const { p, s, b } = makePage();
      const r1 = p.loadStatsPage();
      s[0].resolve(makeStats(3333)); b[0].resolve(makeBreakdown('firsttag'));
      await r1;
      const r2 = p.loadStatsPage();
      const r3 = p.loadStatsPage();
      s[2].resolve(makeStats(5555)); b[2].resolve(makeBreakdown('thirdtag'));
      await r3;
      s[1].reject(new Error('中间失败')); b[1].resolve(makeBreakdown('midtag'));
      await r2;
      assert.ok(els['stats-cards'].innerHTML.includes('5,555'), '中间失败不应覆盖最新');
      assert.ok(!els['stats-cards'].innerHTML.includes('统计读取失败'), '中间失败不应提示错误');
      assert.ok(els['stats-tags'].innerHTML.includes('thirdtag') && !els['stats-tags'].innerHTML.includes('midtag'), '中间标签不覆盖');
    }
    {
      // 30 个标签展开后, 新响应标签为空时按钮应复位
      els['stats-tags-toggle'].listeners.click = [];
      els['tab-stats'].listeners.click = [];
      delete els['tab-stats'].dataset.statsJumps;
      const { p, s, b } = makePage();
      p.bind();
      const r1 = p.loadStatsPage();
      s[0].resolve(makeStats(31));
      b[0].resolve(Object.assign(makeBreakdown('x'), {
        tag_dist: Array.from({ length: 30 }, (_, i) => ({ tag: `t${i}`, count: 30 - i })),
      }));
      await r1;
      assert.strictEqual(els['stats-tags-toggle'].hidden, false, '30 个标签应显示展开按钮');
      assert.strictEqual(els['stats-tags-toggle'].textContent, '展开全部（30）');
      for (const h of els['stats-tags-toggle'].listeners.click) h();
      assert.strictEqual(els['stats-tags-toggle'].getAttribute('aria-expanded'), 'true', '展开后 aria=true');
      assert.ok(els['stats-tags'].innerHTML.includes('t29'), '展开的是新实例标签');
      const r2 = p.loadStatsPage();
      s[1].resolve(makeStats(32));
      b[1].resolve(Object.assign(makeBreakdown('y'), { tag_dist: [] }));
      await r2;
      assert.ok(els['stats-tags'].innerHTML.includes('暂无标签'), '空标签应显示占位');
      assert.strictEqual(els['stats-tags-toggle'].hidden, true, '空标签应隐藏展开按钮');
      assert.strictEqual(els['stats-tags-toggle'].getAttribute('aria-expanded'), 'false', '空标签应复位 aria');
      // 复位后新数据不应沿用旧的展开态
      const r3 = p.loadStatsPage();
      s[2].resolve(makeStats(33));
      b[2].resolve(Object.assign(makeBreakdown('z'), {
        tag_dist: Array.from({ length: 30 }, (_, i) => ({ tag: `u${i}`, count: 30 - i })),
      }));
      await r3;
      assert.strictEqual(els['stats-tags-toggle'].textContent, '展开全部（30）', '空标签后展开态应复位');
      assert.strictEqual(els['stats-tags-toggle'].getAttribute('aria-expanded'), 'false');
    }
  })();
}

run().then(() => {
  console.log('NODE OK');
}, (e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
