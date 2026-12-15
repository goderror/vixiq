'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');

const listeners = {}, window = {};
const document = {
  addEventListener(type, fn, capture) {
    assert.ok(!listeners[type], '事件重复绑定 ' + type);
    if (type === 'error') assert.equal(capture, true);
    listeners[type] = fn;
  },
};
for (const file of ['common/common-utils.js', 'common/work-cards.js']) {
  const src = fs.readFileSync(path.join(__dirname, '../../web/static', file), 'utf8');
  vm.runInNewContext(src, { window, document }, { filename: file });
}
const calls = [];
const record = name => (...args) => calls.push([name, ...args]);
const empty = () => '';
const cards = window.VixiqWorkCards.create({
  ...window.VixiqUtils, r18BlurCls: w => w.is_r18 ? ' blurred' : '',
  imgSrc: url => url, netThumbSrc: w => '/net/' + w.artwork_id,
  r18FlagHtml: empty, deletedTagHtml: empty, sourceLabel: String, authorCellHtml: empty,
  pagesBadgeHtml: empty, pageNumsTitle: empty, pageDetailHtml: empty, cartActionHtml: empty,
  canRedownload: () => true, isSelected: key => key === '5' || key === '5|2',
  getOnlyAid: () => null, netThumbEagerCount: () => 1, getNetEpoch: () => 5,
  NET_THUMB_PLACEHOLDER: '/placeholder.png', netThumbError: record('network'),
  libThumbMissing: record('missing'), actions: {
    setWallpaperAs: record('wall'), libDeletePage: record('delete'),
    addArtworkToCart: record('cart'), jumpAuthor: record('author'),
  },
});
cards.bind();
cards.bind();

const work = { artwork_id: '5', _key: '5', title: 'x&y <t>"', is_r18: true,
  author_id: '7', image_urls: ['/image.png'], pages: [], local_path: 'a.png' };
const page = { ...work, page_num: 2, _key: '5|2' };
const grid = cards.renderWorksGrid([work], true);
const list = cards.renderWorksList([work], true);
const images = cards.renderImageGrid([page]);
const rows = cards.renderImageList([page]);
for (const html of [grid, list, images, rows]) {
  const key = html === images || html === rows ? '5|2' : '5';
  assert.ok(html.includes('data-key="' + key + '" checked'));
  assert.ok(html.includes('x&amp;y &lt;t&gt;&quot;'));
  assert.ok(html.includes('src="/image.png"'));
  assert.doesNotMatch(html, /\son(?:click|error)=/);
}
for (const html of [list, rows]) {
  assert.match(html, /data-work-action="cart" data-work-item="[^"]+">➕/);
}
assert.match(grid, /data-work-action="libOnlyThisWork"/);
assert.match(grid, /blurred/);
assert.match(images, /data-work-action="setWallpaperAs" data-work-id="5" data-work-page="2"/);
assert.match(rows, /data-work-action="libDeletePage" data-work-id="5" data-work-page="2"/);
assert.match(cards.renderImageGrid([{ ...page, file_missing: true }]), /data-work-error="missing"/);
assert.match(rows, /data-work-error="hide"/);

const net = cards.renderWorksGrid([work, { ...work, artwork_id: '6', is_r18: false }], false, true, 1);
assert.match(net, /src="\/net\/5" data-net-src="\/net\/5" data-net-loaded="1"/);
assert.match(net, /fetchpriority="high"/);
assert.match(net, /src="\/placeholder.png" data-net-src="\/net\/6"/);
assert.doesNotMatch(net, /\ssrc="\/net\/6"|class="card-sel"/);
assert.equal(net.match(/data-net-epoch="5"/g).length, 2);
assert.equal(net.match(/data-work-error="network"/g).length, 2);
assert.match(net, /data-net-r18="1"/);
assert.match(net, /data-net-r18="0"/);

function click(workAction, extra) {
  const el = { dataset: { workAction, workId: '5', workPage: '2', ...extra } };
  listeners.click({ target: { closest: sel => sel === '[data-work-action]' ? el : null } });
  return el;
}
const button = click('setWallpaperAs');
click('libDeletePage');
click('jumpAuthor', { workId: '7' });
click('cart', { workItem: JSON.stringify(work) });
click('constructor');
assert.deepEqual(structuredClone(calls), [
  ['wall', '5', 2, button], ['delete', '5', 2], ['author', '7'], ['cart', work],
]);
for (const kind of ['network', 'missing', 'hide']) {
  const img = { dataset: { workError: kind }, style: {} };
  listeners.error({ target: img });
  if (kind === 'hide') assert.equal(img.style.visibility, 'hidden');
  else assert.deepEqual(calls.at(-1), [kind, img]);
}
console.log('NODE OK');
