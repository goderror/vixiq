'use strict';

// 在隔离上下文中运行真实工厂，记录图片请求，不访问网络或桌面。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Target {
  events = new Map();
  addEventListener(name, fn) {
    if (!this.events.has(name)) this.events.set(name, new Set());
    this.events.get(name).add(fn);
  }
  removeEventListener(name, fn) { this.events.get(name)?.delete(fn); }
  count(name) { return this.events.get(name)?.size || 0; }
  total() { return [...this.events.values()].reduce((n, fns) => n + fns.size, 0); }
  dispatchEvent(e) { this.emit(e.type, e); }
  emit(type, data = {}) {
    const e = { type, target: this, preventDefault() {}, stopPropagation() {}, ...data };
    for (const fn of [...(this.events.get(type) || [])]) fn(e);
  }
}

const images = [];
const mounted = new Map();
class Element extends Target {
  nodes = new Map();
  style = {};
  dataset = {};
  clientWidth = 200;
  clientHeight = 200;
  offsetHeight = 0;
  classList = Object.assign(new Set(), {
    contains(c) { return this.has(c); },
    remove(c) { this.delete(c); },
    toggle(c, on = !this.has(c)) { if (on) this.add(c); else this.delete(c); return on; },
  });
  querySelector(selector) {
    if (selector === '.lightbox-next-item' || selector === '.lightbox-prev-item') return null;
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Element());
    return this.nodes.get(selector);
  }
  querySelectorAll(selector) {
    return selector === '.lightbox-img.lb-layer' ? this.layers ??= [new Element(), new Element()] : [];
  }
  closest() { return null; }
  remove() { if (mounted.get(this.id) === this) mounted.delete(this.id); }
  removeAttribute(key) { delete this[key]; }
  setAttribute(key, value) { this[key] = value; }
  set src(url) { if (url) images.push(url); }
}

const timers = [];
const window = Object.assign(new Target(), { innerWidth: 1000, innerHeight: 800, setTimeout(fn) { timers.push(fn); } });
const document = Object.assign(new Target(), {
  body: { appendChild(el) { mounted.set(el.id, el); } },
  getElementById: id => mounted.get(id) || null,
  createElement: () => new Element(),
});
const context = vm.createContext({ window, document, Event, Image: Element, setTimeout: window.setTimeout });
for (const name of ['zoom', 'local', 'remote']) {
  const file = path.resolve(__dirname, '../../web/static/viewer/lightbox-' + name + '.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
}
const { setupZoom } = window.VixiqLightboxZoom.create({});
const deps = {
  setupZoom, getSafemode: () => true, R18_MASK_SVG: 'masked', imgSrc: x => x,
  fmtSize: String, esc: String, pageIsExtra: () => false, cancelJpgConvert() {},
  libraryJpg: { isOpen: () => false, closeIfDifferent() {}, updateViewer() {} },
};
const { openLightbox } = window.VixiqLightboxLocal.create(deps);
const current = () => document.getElementById('lightbox');
function assertActive() {
  assert.ok(current());
  assert.equal(document.count('keydown'), 1);
  assert.equal(window.count('pointermove'), 1);
  assert.equal(window.count('resize'), 1);
}
function assertClosed() {
  assert.equal(current(), null);
  assert.equal(document.total(), 0);
  assert.equal(window.total(), 0);
}
function assertMasked(lb) {
  assert.deepEqual([...new Set(images)], ['masked']);
  assert.equal(lb.layers.length, 2);
  assert.ok(lb.layers.every(el => el.classList.contains('blur-r18')));
  lb.querySelector('.lightbox-img-wrap').emit('click');
  assert.ok(!lb.classList.contains('is-zoom'));
}

function testZoom() {
  const lb = new Element(), wrap = new Element(), layers = [new Element(), new Element()];
  const z = setupZoom(lb, wrap, layers, () => {}, () => [400, 400]);
  wrap.emit('click');
  assert.ok(z.isZoom());
  const mouse = { pointerId: 1, pointerType: 'mouse', button: 0 };
  wrap.emit('pointerdown', { ...mouse, clientX: 100, clientY: 100 });
  window.emit('pointermove', { ...mouse, clientX: 500, clientY: 50 });
  window.emit('pointerup', mouse);
  for (const el of layers) assert.match(el.style.transform, /translate\(100px,\s*-50px\)/);
  wrap.emit('click');
  assert.ok(z.isZoom(), '拖动后吞掉一次点击');
  wrap.emit('click');
  assert.ok(!z.isZoom());
  z.setBlocked(true);
  wrap.emit('click');
  assert.ok(!z.isZoom());
  z.teardown();
  assert.equal(wrap.total(), 0);
  assertClosed();
}

const work = { artwork_id: 'a1', is_r18: true };
const pages = [{ ...work, page_num: 0, url: '/api/img?u=local' }];
function testLocal() {
  images.length = 0;
  openLightbox(work, pages);
  assertActive();
  assertMasked(current());
  current().querySelector('.lightbox-reveal').emit('click');
  assert.ok(images.some(url => url.includes('_reveal=1')));
  assert.equal(pages[0]._reveal, undefined, '查看器不能修改共享页的解锁状态');
  images.length = 0;
  window.emit('vixiq:safemode', { detail: { enabled: true } });
  assert.ok(timers.length, '解锁后已排入原图请求');
  timers.splice(0).forEach(fn => fn());
  assertMasked(current());
  current().querySelector('.lightbox-reveal').emit('click');
  assert.ok(images.some(url => url.includes('_reveal=1')));
  document.emit('keydown', { key: 'Escape' });
  assertClosed();
  images.length = 0;
  openLightbox(work, pages);
  timers.splice(0).forEach(fn => fn());
  assertMasked(current());
  document.emit('keydown', { key: 'Escape' });
  assertClosed();
}

const card = { dataset: { aid: '7' } };
const result = {
  status: 'ok', artwork: { is_r18: true },
  pages: [0, 1].map(i => ({ page_num: i, low: 'low' + i, high: 'high' + i, thumb: 'thumb' + i })),
};
async function testRemote() {
  const calls = [];
  const { openRemoteLightbox } = window.VixiqLightboxRemote.create({
    ...deps, api: async url => { calls.push(url); return result; },
  });
  images.length = 0;
  await openRemoteLightbox(card);
  assert.deepEqual(calls, ['/api/artwork/7/pages']);
  assertActive();
  const lb = current();
  assertMasked(lb);
  const strip = lb.querySelector('.lb-remote-strip');
  assert.match(strip.innerHTML, /src="masked"/);
  assert.doesNotMatch(strip.innerHTML, /thumb[01]/);
  lb.querySelector('.lightbox-reveal').emit('click');
  assert.ok(images.includes('low0'));
  assert.match(strip.innerHTML, /thumb0/);
  assert.doesNotMatch(strip.innerHTML, /thumb1/);
  images.length = 0;
  document.emit('keydown', { key: 'ArrowRight' });
  assertMasked(lb);
  assert.equal(lb.querySelector('.lb-nav').textContent, '2 / 2');
  lb.querySelector('.lightbox-reveal').emit('click');
  assert.ok(images.includes('low1'));
  images.length = 0;
  window.emit('vixiq:safemode', { detail: { enabled: true } });
  assertMasked(lb);
  assert.doesNotMatch(strip.innerHTML, /thumb[01]/);
  document.emit('keydown', { key: 'ArrowLeft' });
  assertMasked(lb);
  lb.emit('click');
  assertClosed();
}

async function testSwitch() {
  let finish;
  const { openRemoteLightbox } = window.VixiqLightboxRemote.create({
    ...deps, api: () => new Promise(resolve => { finish = resolve; }),
  });
  openLightbox(work, pages);
  const local = current();
  const pending = openRemoteLightbox(card);
  const remote = current();
  assert.notEqual(remote, local);
  assertActive();
  openLightbox(work, pages);
  const next = current();
  assert.notEqual(next, remote);
  assertActive();
  images.length = 0;
  finish({ ...result, artwork: { is_r18: false } });
  await pending;
  assert.deepEqual(images, [], '已关闭的远端窗口不得继续加载图片');
  assert.equal(current(), next);
  document.emit('keydown', { key: 'Escape' });
  assertClosed();
}

(async () => {
  testZoom();
  testLocal();
  await testRemote();
  await testSwitch();
  console.log('NODE OK');
})().catch(err => { console.error(err); process.exitCode = 1; });
