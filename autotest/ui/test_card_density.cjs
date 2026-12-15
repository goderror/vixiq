'use strict';
// 真实 web/static/common/card-density.js 工厂 + 最小模拟 DOM / 存储 / 事件 / 定时器
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SRC = path.resolve(__dirname, '..', '..', 'web', 'static', 'common/card-density.js');
const CODE = fs.readFileSync(SRC, 'utf8');

class Cls {
  constructor(s = '') { this.s = new Set(s.split(/\s+/).filter(Boolean)); }
  add(...c) { c.forEach(x => this.s.add(x)); }
  remove(...c) { c.forEach(x => this.s.delete(x)); }
  contains(c) { return this.s.has(c); }
  toggle(c, f) { const on = f === undefined ? !this.s.has(c) : !!f; on ? this.s.add(c) : this.s.delete(c); return on; }
}
class El {
  constructor(tag, cls = '', id = '') {
    this.tag = tag.toUpperCase(); this.id = id; this.cls = new Cls(cls); this.children = [];
    this.parent = null; this.attrs = {}; this.style = {}; this.ev = {};
    this.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  get classList() { return this.cls; }
  get title() { return this.attrs.title || ''; }
  set title(v) { this.attrs.title = v; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  contains(n) { return n === this || this.children.some(c => c.contains(n)); }
  matches(sel) {
    return sel.split(',').some(s => {
      const p = s.trim().split(/\s+/); if (!part(this, p.pop())) return false;
      let n = this.parent;
      while (p.length && n) { if (part(n, p[p.length - 1])) p.pop(); n = n.parent; }
      return !p.length;
    });
  }
  closest(sel) { for (let n = this; n; n = n.parent) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) {
    const out = []; const walk = n => n.children.forEach(c => { if (c.matches(sel)) out.push(c); walk(c); });
    walk(this); return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() { return this.rect; }
  setRect(l, t, w, h) { this.rect = { left: l, top: t, width: w, height: h, right: l + w, bottom: t + h }; }
  addEventListener(t, fn) { (this.ev[t] = this.ev[t] || []).push(fn); }
  fire(t, e = {}) { (this.ev[t] || []).slice().forEach(fn => fn(Object.assign({ type: t, target: this }, e))); }
  insertAdjacentHTML(pos, html) {
    const d = new El('div', 'wf-line'); d.text = html; d.parent = this; this.children.unshift(d);
  }
  cloneNode() {
    const c = new El(this.tag, [...this.cls.s].join(' '), this.id);
    c.attrs = Object.assign({}, this.attrs);
    this.children.forEach(ch => c.appendChild(ch.cloneNode()));
    return c;
  }
}
function part(el, tok) {
  const m = /^(?:([A-Za-z]+))?(#[\w-]+)?((?:\.[\w-]+)*)$/.exec(tok);
  return !!m && (!m[1] || el.tag === m[1].toUpperCase()) && (!m[2] || el.id === m[2].slice(1))
    && (!m[3] || m[3].slice(1).split('.').every(c => el.cls.contains(c)));
}

function env(raw = {}) {
  const doc = new El('document'), body = doc.appendChild(new El('body'));
  doc.body = body;
  const main = doc.appendChild(new El('main', '', 'main'));
  const btn = doc.appendChild(new El('button', '', 'cards-density-btn'));
  const top = body.appendChild(new El('div', 'topbar'));
  const lib = body.appendChild(new El('div', '', 'tab-library'));
  const wp = body.appendChild(new El('div', '', 'tab-wallpapers'));
  const mk = (p, cls, labelCls, l, t, w, h) => {
    const card = p.appendChild(new El('div', cls)); card.attrs['data-key'] = 'k'; card.setRect(l, t, w, h);
    const lbl = card.appendChild(new El('div', labelCls)); lbl.setRect(l, t, w, 24);
    card.appendChild(new El('div', 'thumb'));
    return card;
  };
  const work = mk(lib, 'work-card', 'w-body', 10, 100, 200, 180);
  const wf = mk(wp, 'wf-card wf-lib-card', 'wf-meta', 10, 700, 200, 180);
  const store = Object.assign({}, raw), timeouts = new Map(), rafs = new Map();
  let tid = 0, rid = 0, now = 0, hit = null;
  const win = {
    document: doc, innerHeight: 900,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    addEventListener(t, fn) { (win.ev[t] = win.ev[t] || []).push(fn); },
    setTimeout(fn, ms) { timeouts.set(++tid, { fn, at: now + ms }); return tid; },
    clearTimeout(id) { timeouts.delete(id); },
    requestAnimationFrame(fn) { rafs.set(++rid, fn); return rid; },
    cancelAnimationFrame(id) { rafs.delete(id); },
  };
  win.window = win;
  win.ev = {};
  win.emit = (t, e = {}) => (win.ev[t] || []).slice().forEach(fn => fn(Object.assign({ type: t }, e)));
  doc.elementFromPoint = () => hit;
  vm.runInNewContext(CODE, win, { filename: SRC });
  const api = win.VixiqCardDensity.create({ $: s => doc.querySelector(s) });
  const frame = () => { for (const [id, fn] of [...rafs]) { rafs.delete(id); fn(); } };
  const advance = ms => {
    now += ms;
    for (const [id, t] of [...timeouts]) if (t.at <= now) { timeouts.delete(id); t.fn(); }
  };
  return {
    win, doc, body, main, btn, top, lib, work, wf, store, timeouts, rafs, api,
    hit: n => { hit = n; }, move: (x, y) => doc.fire('mousemove', { clientX: x, clientY: y }),
    peek: () => body.querySelector('.card-peek'), frame, advance,
  };
}
const P = [20, 110];

// 1) bind 幂等（window 事件桩 + 存储恢复 + 点击 + 标题/aria）
{
  const e = env({ 'vixiq.cards.collapsed': '1' });
  const wm = () => (e.win.ev['vixiq:safemode'] || []).length;
  e.api.bind();
  const a = [e.doc.ev.mousemove.length, e.doc.ev['vixiq:tab-change'].length, e.doc.ev.mouseleave.length, wm(), e.btn.ev.click.length, e.main.ev.scroll.length];
  e.api.bind();
  assert.deepStrictEqual([e.doc.ev.mousemove.length, e.doc.ev['vixiq:tab-change'].length, e.doc.ev.mouseleave.length, wm(), e.btn.ev.click.length, e.main.ev.scroll.length], a, 'bind 应幂等');
  assert.ok(e.main.cls.contains('cards-collapsed'), '存储恢复收起态');
  assert.strictEqual(e.btn.getAttribute('aria-pressed'), 'true');
  assert.ok(e.btn.title.length > 0, '应设置标题');
  e.btn.fire('click');
  assert.ok(!e.main.cls.contains('cards-collapsed') && e.store['vixiq.cards.collapsed'] === '0');
  assert.strictEqual(e.btn.getAttribute('aria-pressed'), 'false');
  e.btn.fire('click');
  assert.ok(e.main.cls.contains('cards-collapsed') && e.store['vixiq.cards.collapsed'] === '1');
}

// 2) 图库悬停：标题条 + 500ms 展开，浮层样式与清理
{
  const e = env({ 'vixiq.cards.collapsed': '1' }); e.api.bind();
  e.hit(e.work.children[0]);
  e.move(...P);
  assert.strictEqual(e.rafs.size, 1, 'mousemove 应排队 RAF');
  e.frame();
  assert.strictEqual(e.timeouts.size, 1, '应排队 500ms timer');
  e.advance(499); assert.strictEqual(e.peek(), null, '499ms 不应展开');
  e.advance(1);
  const p = e.peek();
  assert.ok(p && p.cls.contains('card-peek'), '500ms 后应展开');
  assert.strictEqual(p.getAttribute('data-key'), null);
  assert.strictEqual(p.querySelector('.thumb'), null, '应移除缩略图');
  assert.strictEqual(p.style.left, '10px'); assert.strictEqual(p.style.width, '200px');
  assert.strictEqual(p.style.top, '280px'); assert.strictEqual(p.style.maxHeight, '612px');
  // 浮层内保持展开
  e.hit(p); e.move(20, 400); e.frame(); e.advance(600);
  assert.strictEqual(e.peek(), p, '浮层内应复用同一浮层');
}

// 3) 遮挡与命中区：topbar 遮挡 / 缩略图 / 非图库壁纸卡 不展开
{
  const e = env({ 'vixiq.cards.collapsed': '1' }); e.api.bind();
  e.hit(e.top); e.move(...P); e.frame(); e.advance(600);
  assert.strictEqual(e.peek(), null, '吸顶栏遮挡不得展开');
  e.hit(e.work.children[1]); e.move(20, 200); e.frame(); e.advance(600);
  assert.strictEqual(e.peek(), null, '缩略图上不应展开');
}

// 4) 壁纸浮层：底部不足时贴底 + 来源行
{
  const e = env({ 'vixiq.cards.collapsed': '1' }); e.api.bind();
  e.hit(e.wf.children[0]); e.move(20, 710); e.frame(); e.advance(500);
  const p = e.peek();
  assert.ok(p, 'wf-card 应展开');
  assert.strictEqual(p.style.bottom, '8px');
  assert.strictEqual(p.style.maxHeight, '192px');
  assert.strictEqual(p.querySelector('.wf-thumb'), null);
  const line = p.querySelector('.wf-line');
  assert.ok(line && /图库原图/.test(line.text), '应注入来源行');
}

// 5) 滚动 / 离开 / 切页 / 安全模式：取消 RAF、清除 timer 与旧浮层
{
  const cases = [
    ['scroll', e => e.main.fire('scroll')],
    ['mouseleave', e => e.doc.fire('mouseleave')],
    ['tab-change', e => e.doc.fire('vixiq:tab-change')],
    ['safemode', e => e.win.emit('vixiq:safemode')],
    ['pagehide', e => e.win.emit('pagehide')],
  ];
  for (const [name, clear] of cases) {
    const e = env({ 'vixiq.cards.collapsed': '1' }); e.api.bind();
    e.hit(e.work.children[0]);
    e.move(...P); clear(e);
    assert.strictEqual(e.rafs.size, 0, name + ': 应取消 RAF');
    e.move(...P); e.frame();
    assert.strictEqual(e.timeouts.size, 1, name + ': 应有 timer');
    clear(e);
    assert.strictEqual(e.timeouts.size, 0, name + ': 应清除 timer');
    e.advance(1000);
    assert.strictEqual(e.peek(), null, name + ': 旧 timer 不应展开');
    e.move(...P); e.frame(); e.advance(500);
    const p = e.peek(); assert.ok(p, name + ': 应可重新展开');
    clear(e);
    assert.strictEqual(e.peek(), null, name + ': 应移除旧浮层');
  }
}

// 6) 等待期间命中目标被遮挡，到期重新核验不展开
{
  const e = env({ 'vixiq.cards.collapsed': '1' }); e.api.bind();
  e.hit(e.work.children[0]); e.move(...P); e.frame();
  e.hit(e.top); e.advance(500);
  assert.strictEqual(e.peek(), null, '到期应重新命中校验');
}

console.log('NODE OK');
