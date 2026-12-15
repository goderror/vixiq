'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(file, document = {}) {
  const window = {};
  const src = fs.readFileSync(path.resolve(__dirname, '../../web/static', file), 'utf8');
  vm.runInNewContext(src, { window, document }, { filename: file });
  return window;
}

function testPages() {
  const document = { createElement: tag => ({ tag }) };
  const img = load('common/image-utils.js', document).VixiqImageUtils.create({ esc: String });
  assert.match(img.pagesBadgeHtml({ page_count: '3', pages: [{}] }), />1\/3</);
  assert.match(img.pagesBadgeHtml({ page_count: '', total_pages: 4 }), />4</);
  assert.equal(img.pagesBadgeHtml({ pages: [] }), '');
  assert.equal(img.pageIsExtra({ total_pages: 2 }, { page_num: 2 }), true);
  assert.equal(img.pageIsExtra({ page_count: 2, total_pages: 9 }, { page_num: 3, origin: 'merged' }), false);
  assert.equal(img.pageIsExtra({}, { page_num: 2, origin: 'merged' }), true);
  assert.equal(img.pageIsExtra({}, { page_num: 2, origin: 'original' }), false);
  assert.equal(img.pageIsExtra({ total_pages: 2 }, null), false);
  assert.equal(img.pageDetailHtml({ total_pages: 3, pages: [] }), '原 3 页 · 库内 0 张');
  assert.equal(img.pageDetailHtml({ pages: [] }), '页数未知 · 库内 0 张');
  const pages = Array.from({ length: 14 }, (_, i) => ({ page_num: 14 - i, origin: 'merged' }));
  const before = pages.slice();
  assert.equal(img.pageDetailHtml({ total_pages: 12, pages }),
    '原 12 页 · 库内 p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12* …（3 附加）');
  assert.deepEqual(pages, before);
  assert.equal(img.pageNumsTitle({ total_pages: 2, pages: [{ page_num: 1 }, { page_num: 2 }] }),
    '库内页: p1, p2* 合并附加');
  assert.equal(img.pageNumsTitle({}), '库内暂无图片');
  assert.match(img.deletedTagHtml({ deleted: true }), /原作品已失效/);
  assert.equal(img.deletedTagHtml({ title: '失效' }), '');
  let node;
  img.libThumbMissing({ replaceWith(n) { node = n; } });
  assert.equal(node.tag, 'div');
  assert.equal(node.className, 'thumb thumb-missing');
  assert.match(node.innerHTML, /缺失/);
  assert.equal(node.title, '本地文件已缺失，且没有缓存的缩略图');
}

async function testSafety() {
  const log = [];
  const image = () => ({ src: 'old', setAttribute(k, v) { this[k] = v; } });
  const desktopImg = image(), listImg = image(), galleryImg = image();
  const lib = { _libSig: 'old', querySelectorAll: s => s === 'img.thumb' ? [galleryImg] : [] };
  const doc = { querySelectorAll(s) {
    assert.match(s, /#wall-card \.wall-thumb/);
    assert.match(s, /#lib-modal img\.wf-detail-img/);
    assert.match(s, /#wf-result img/);
    return [desktopImg, listImg];
  } };
  let listed = true, desktopData = true, active = 'trash';
  const desktop = {
    invalidate: () => log.push('invalidate'),
    hasData: () => desktopData,
    wallRefresh(opts) { assert.equal(opts.deep, false); log.push('desktop'); },
  };
  const selects = { '#lib-result': lib, '#wall-card': {} };
  const $ = key => selects[key] || (selects[key] = { value: '', selectedIndex: 0 });
  const requests = [];
  let manager;
  const media = load('common/media-safety.js', doc).VixiqMediaSafety.create({
    $, isTabActive: tab => tab === active,
    loadLibrary(opts) { assert.equal(opts.force, true); log.push('lib'); },
    loadTrash: () => log.push('trash'), redrawSearch: () => log.push('search'),
    loadReverseStatus: () => log.push('reverse'),
    hasWallList: () => listed, wallFilesPaint: () => log.push('paint'),
    wallFilesLoad: () => manager.wallFilesLoad(), getDesktop: () => desktop,
  });
  // 让真实列表工厂判断哪次回包可以解除过渡，不在测试中提前模拟成功。
  const state = { WFA: { loading: 0 }, WF_SEL: new Set(), WF_LIB_SEL: new Set() };
  manager = load('wallpaper/wallpaper-manager.js').VixiqWallpaperManager.create({
    $, api(url) {
      if (url === '/api/wallpaper/groups') return Promise.resolve({ ok: true, items: [] });
      assert.equal(url, '/api/wallpaper/files?compact=1');
      return new Promise((resolve, reject) => requests.push({ resolve, reject }));
    },
    esc: String, getSafemode: media.getSafemode, getState: () => state,
    setData: data => log.push('list-' + data.id), wallLibraryEntries: () => [],
    wallFilesPaint: () => log.push('paint'), safemodeSettlePending: media.safemodeSettlePending,
  });
  const mask = media.R18_MASK_SVG, safe = { is_r18: 0 }, restricted = { is_r18: 1 };
  const remote = 'https://example.invalid/a b?q=1&x=%', local = '/api/local-img?x=1';
  const proxy = '/api/img?url=' + encodeURIComponent(remote);
  assert.equal(media.getSafemode(), true);
  assert.match(mask, /^data:image\/svg\+xml/);
  assert.equal(media.imgSrc(remote, restricted), mask);
  assert.equal(media.imgSrc(local, restricted), mask);
  assert.equal(media.imgSrc(local, safe), local);
  assert.equal(media.imgSrc(remote, safe), proxy);
  assert.equal(media.imgSrc(null, safe), '');
  for (const work of [null, {}, { is_r18: null }, { is_r18: '0' }, restricted]) {
    assert.equal(media.safeThumb(remote, work), mask);
  }
  assert.equal(media.safeThumb(local, safe), local);
  assert.equal(media.r18BlurCls(restricted), ' blur-r18');
  assert.match(media.r18FlagHtml(restricted), /r18-flag/);
  media.setSafemode(false);
  assert.equal(media.r18BlurCls(restricted), '');
  assert.equal(media.r18FlagHtml(restricted), '');
  assert.equal(media.safeThumb(remote, null), proxy);
  assert.equal(media.imgSrc(local, restricted), local);
  media.setSafemode(undefined);
  assert.equal(media.getSafemode(), true);

  const failed = media.refreshAllThumbViews();
  assert.equal(lib._libSig, '');
  for (const im of [desktopImg, listImg, galleryImg]) assert.equal(im.src, mask);
  assert.deepEqual(log, ['lib', 'trash', 'search', 'paint']);
  assert.equal(media.safeThumb(local, safe), mask);
  requests[0].reject(new Error('offline'));
  await failed;
  assert.match(selects['#wf-result'].innerHTML, /offline/);
  assert.ok(media.isPending(), '列表失败不能解除遮挡');

  active = 'reverse';
  log.length = 0;
  const old = media.refreshAllThumbViews();
  assert.deepEqual(log, ['lib', 'search', 'reverse', 'paint']);
  const latest = media.refreshAllThumbViews();
  log.length = 0;
  requests[1].resolve({ ok: true, items: [], id: 'old' });
  await old;
  assert.deepEqual(log, []);
  assert.ok(media.isPending(), '过期分级不得放行');
  requests[2].resolve({ ok: true, items: [], id: 'new' });
  await latest;
  assert.equal(media.isPending(), false);
  assert.equal(media.safeThumb(local, safe), local);
  assert.equal(media.safeThumb(local, restricted), mask);
  assert.deepEqual(log, ['list-new', 'paint', 'paint', 'invalidate', 'desktop']);
  log.length = 0;
  media.safemodeSettlePending();
  assert.deepEqual(log, []);

  const late = media.refreshAllThumbViews();
  assert.ok(media.isPending());
  media.setSafemode(false);
  assert.equal(media.isPending(), false);
  log.length = 0;
  active = 'library';
  await media.refreshAllThumbViews();
  requests[3].resolve({ ok: true, items: [], id: 'late' });
  await late;
  assert.deepEqual(log, ['lib', 'search', 'paint', 'invalidate', 'desktop']);

  listed = desktopData = false;
  log.length = 0;
  await media.refreshAllThumbViews();
  assert.deepEqual(log, ['lib', 'search']);
  media.setSafemode(true);
  log.length = 0;
  await media.refreshAllThumbViews();
  assert.equal(media.isPending(), false);
  assert.deepEqual(log, ['lib', 'search', 'invalidate', 'desktop']);
}

testPages();
testSafety().then(() => console.log('NODE OK')).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
