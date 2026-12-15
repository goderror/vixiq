'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const SRC = path.resolve(__dirname, '..', '..', 'web', 'static', 'system/app-navigation.js');
const code = fs.readFileSync(SRC, 'utf8');
const plain = v => JSON.parse(JSON.stringify(v));

/* 迷你节点：只支持测试用到的行为，不做通用 DOM 解析 */
function node(tag, attrs, parent) {
  const n = { tag, cls: new Set(), data: {}, attrs: {}, children: [], parent: null, value: '', l: {}, hidden: false, focusCalls: [], scrollTop: 0 };
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'id') n.id = v;
    else if (k === 'class') v.split(/\s+/).filter(Boolean).forEach(c => n.cls.add(c));
    else if (k.startsWith('data-')) n.data[k.slice(5)] = v;
    else n.attrs[k] = String(v);
  }
  n.dataset = n.data;
  n.classList = {
    add: (...c) => c.forEach(x => n.cls.add(x)),
    remove: (...c) => c.forEach(x => n.cls.delete(x)),
    contains: c => n.cls.has(c),
    toggle: (c, f) => { const on = f === undefined ? !n.cls.has(c) : !!f; on ? n.cls.add(c) : n.cls.delete(c); return on; },
  };
  n.getAttribute = k => (k in n.attrs ? n.attrs[k] : null);
  n.setAttribute = (k, v) => { n.attrs[k] = String(v); };
  n.addEventListener = (t, fn) => { (n.l[t] = n.l[t] || []).push(fn); };
  n.appendChild = c => { c.parent = n; n.children.push(c); return c; };
  n.focus = (...a) => { n.focusCalls.push(a); };
  n.matches = sel => sel.split(',').some(part => {
    const key = part.trim();
    if (key === 'button[data-mtab]') return n.tag === 'button' && n.dataset.mtab != null;
    if (key.startsWith('.')) return n.cls.has(key.slice(1));
    if (key.startsWith('#')) return n.id === key.slice(1);
    return key === n.tag;
  });
  n.closest = sel => { for (let x = n; x; x = x.parent) if (x.matches(sel)) return x; return null; };
  n.querySelector = sel => n.children.find(c => c.matches(sel)) || null;
  n.click = () => n.dispatch('click');
  n.dispatch = (type, props) => {
    const ev = Object.assign({ type, target: n, defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } }, props);
    for (let x = n; x && !ev.stopped; x = x.parent) (x.l[type] || []).slice().forEach(fn => fn.call(x, ev));
    return ev;
  };
  if (parent) parent.appendChild(n);
  return n;
}

function buildEnv() {
  const doc = node('#document'), body = node('body', {}, doc);
  doc.body = body;
  doc.dispatchEvent = ev => doc.dispatch(ev.type, ev);
  const main = node('main', {}, body);
  const tabs = [node('button', { class: 'tab active', 'data-tab': 'home' }, body), node('button', { class: 'tab', 'data-tab': 'lib' }, body), node('div', { class: 'tab' }, body)];
  const mTabs = [node('button', { class: 'm-tab active', 'data-mtab': 'home' }, body), node('button', { class: 'm-tab', 'data-mtab': 'lib' }, body)];
  const pages = [node('section', { class: 'tabpage active', id: 'tab-home' }, body), node('section', { class: 'tabpage', id: 'tab-lib' }, body)];
  const mMore = node('button', { class: 'm-more', 'aria-expanded': 'false' }, body);
  const mSheet = node('div', { id: 'm-more-sheet', class: 'hidden' }, body);
  const sheetBtn = node('button', { 'data-mtab': 'lib' }, mSheet);
  const sheetClose = node('div', { class: 'm-sheet-close' }, mSheet);
  const filterBtn = node('button', { id: 'lib-filter-btn', 'aria-expanded': 'false' }, body);
  const filterSheet = node('div', { id: 'lib-filters' }, body);
  const filterInput = node('input', { class: 'f-input' }, filterSheet);
  const filterDone = node('button', { id: 'lib-filter-done' }, filterSheet);
  const outside = node('div', { class: 'outside' }, body);
  const toTop = node('button', { id: 'to-top' }, body);
  main.scrollTop = 0;
  main.scrollTo = o => { main.scrolled = plain(o); main.scrollTop = o.top; };
  const box = node('div', { class: 'search-box' }, body);
  const input = node('input', { class: 'q' }, box);
  const clearBtn = node('button', { class: 'input-clear' }, box);
  clearBtn.hidden = true;
  const loose = node('input', {}, body);
  const timers = [];
  const win = node('#window');
  const images = [];
  class ImageStub { get src() { return this._src; } set src(v) { this._src = v; images.push(this); } }
  const sb = {
    window: win, document: doc, console, Event: function () {}, CustomEvent: function (t, o) { Object.assign(this, { type: t }, o); },
    Image: ImageStub, setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false, ran: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; },
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(code, sb, { filename: 'system/app-navigation.js' });
  // selector→元素映射，直接指向已建节点
  const map = { '.m-more': mMore, '#m-more-sheet': mSheet, '#lib-filter-btn': filterBtn, '#lib-filters': filterSheet, '#lib-filter-done': filterDone, '#to-top': toTop, 'main': main, '#tab-home': pages[0], '#tab-lib': pages[1] };
  const multi = { '.tab': tabs, '.m-tab': mTabs, '.tabpage': pages, '.tab[data-tab]': tabs.filter(t => t.dataset.tab), '.m-tab[data-mtab]': mTabs, 'input, select, button': [filterInput] };
  const $ = s => map[s] || null;
  const $$ = s => multi[s] || (map[s] ? [map[s]] : []);
  return { sb, doc, body, main, tabs, mTabs, pages, sheetBtn, sheetClose, filterBtn, filterSheet, filterInput, filterDone, outside, toTop, input, clearBtn, loose, timers, images, $, $$ };
}

const flush = env => { const done = env.timers.filter(t => !t.cleared && !t.ran); done.forEach(t => { t.ran = true; t.fn(); }); return done.length; };
function makeNav(env) {
  const calls = { tab: [], act: [], enter: [] };
  const nav = env.sb.window.VixiqAppNavigation.create({
    $: env.$, $$: env.$$,
    onTabChange: n => calls.tab.push(n),
    actPush: (k, m, meta) => calls.act.push([k, m, meta]),
    onEnter: { lib: () => calls.enter.push('lib'), home: () => calls.enter.push('home') },
  });
  return { nav, calls };
}

const results = [];
const test = (name, fn) => { try { fn(); results.push(['OK  ', name]); } catch (e) { results.push(['FAIL', name + ' :: ' + e.message]); } };

test('工厂 API 与 bind 幂等', () => {
  const env = buildEnv(); const { nav, calls } = makeNav(env);
  ['isTabActive', 'switchTab', 'attachInputClear', 'bind'].forEach(k => assert.strictEqual(typeof nav[k], 'function'));
  nav.bind(); nav.bind(); nav.bind();
  env.tabs[0].click(); env.tabs[1].click();
  assert.deepStrictEqual(calls.tab, ['home', 'lib']);
  assert.strictEqual(calls.act.length, 2);
  assert.strictEqual(env.images.length, 1);
  env.tabs[2].click();
  assert.deepStrictEqual(calls.tab, ['home', 'lib']);
});

test('桌面与窄屏切页同步高亮并记录日志', () => {
  const env = buildEnv(); const { nav, calls } = makeNav(env);
  let detail = null; env.doc.addEventListener('vixiq:tab-change', e => { detail = e.detail; });
  nav.bind(); env.tabs[1].click();
  assert.ok(env.tabs[1].classList.contains('active') && !env.tabs[0].classList.contains('active'));
  assert.ok(env.mTabs[1].classList.contains('active') && !env.pages[0].classList.contains('active'));
  assert.ok(env.pages[1].classList.contains('active') && nav.isTabActive('lib') && !nav.isTabActive('home'));
  assert.deepStrictEqual(plain(detail), { name: 'lib' });
  assert.deepStrictEqual(calls.enter, ['lib']);
  assert.deepStrictEqual(plain(calls.act[0]), ['NAV', '切换页面 → lib', {}]);
  env.mTabs[0].click();
  assert.deepStrictEqual(calls.tab, ['lib', 'home']);
  assert.ok(env.pages[0].classList.contains('active'));
});

test('更多菜单开关与内部按钮切页', () => {
  const env = buildEnv(); const { nav, calls } = makeNav(env); nav.bind();
  const sheet = env.$('#m-more-sheet'), more = env.$('.m-more');
  more.click(); assert.ok(!sheet.classList.contains('hidden')); assert.strictEqual(more.getAttribute('aria-expanded'), 'true');
  more.click(); assert.ok(sheet.classList.contains('hidden')); assert.strictEqual(more.getAttribute('aria-expanded'), 'false');
  more.click(); env.sheetBtn.click();
  assert.deepStrictEqual(calls.tab, ['lib']); assert.ok(sheet.classList.contains('hidden'));
  more.click(); env.sheetClose.click(); assert.ok(sheet.classList.contains('hidden')); assert.strictEqual(more.getAttribute('aria-expanded'), 'false');
});

test('筛选抽屉：开启与 60ms 聚焦', () => {
  const env = buildEnv(); const { nav } = makeNav(env); nav.bind();
  env.filterBtn.click();
  assert.ok(env.filterSheet.classList.contains('m-open') && env.body.classList.contains('lib-filter-open'));
  assert.strictEqual(env.filterBtn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(env.timers.length, 1); assert.strictEqual(env.timers[0].ms, 60);
  assert.strictEqual(env.filterInput.focusCalls.length, 0);
  assert.strictEqual(flush(env), 1);
  assert.deepStrictEqual(plain(env.filterInput.focusCalls), [[{ preventScroll: true }]]);
});

test('筛选抽屉：快速开关两次取消待执行焦点', () => {
  const env = buildEnv(); const { nav } = makeNav(env); nav.bind();
  env.filterBtn.click(); env.filterBtn.click(); env.filterBtn.click();
  assert.strictEqual(env.timers.length, 2);
  assert.ok(env.timers[0].cleared && !env.timers[1].cleared);
  flush(env); assert.strictEqual(env.filterInput.focusCalls.length, 1);
  env.filterBtn.click();
  assert.strictEqual(env.timers.length, 2);
  assert.ok(!env.filterSheet.classList.contains('m-open'));
  assert.strictEqual(flush(env), 0); assert.strictEqual(env.filterInput.focusCalls.length, 1);
});

test('筛选抽屉：完成按钮/Esc/外部点击/切页/pagehide 关闭', () => {
  const env = buildEnv(); const { nav, calls } = makeNav(env); nav.bind();
  const open = () => env.filterBtn.click();
  const closed = () => { assert.ok(!env.filterSheet.classList.contains('m-open')); assert.ok(!env.body.classList.contains('lib-filter-open')); assert.strictEqual(env.filterBtn.getAttribute('aria-expanded'), 'false'); };
  open(); env.filterInput.click(); assert.ok(env.filterSheet.classList.contains('m-open'));
  env.filterDone.click(); closed(); assert.strictEqual(flush(env), 0); assert.strictEqual(env.filterInput.focusCalls.length, 0);
  assert.strictEqual(env.filterBtn.focusCalls.length, 1);
  assert.deepStrictEqual(plain(env.filterBtn.focusCalls), [[{ preventScroll: true }]]);
  open(); env.doc.dispatch('keydown', { key: 'Escape' }); closed(); assert.strictEqual(flush(env), 0);
  assert.strictEqual(env.filterBtn.focusCalls.length, 2);
  env.doc.dispatch('keydown', { key: 'Enter' });
  assert.strictEqual(env.filterBtn.focusCalls.length, 2);
  open(); env.outside.click(); closed(); assert.strictEqual(flush(env), 0);
  assert.strictEqual(env.filterBtn.focusCalls.length, 2);
  open(); nav.switchTab('lib'); closed(); assert.deepStrictEqual(calls.tab, ['lib']); assert.strictEqual(flush(env), 0);
  assert.strictEqual(env.filterBtn.focusCalls.length, 2);
  open(); env.sb.window.dispatch('pagehide'); closed(); assert.strictEqual(flush(env), 0);
  assert.strictEqual(env.filterBtn.focusCalls.length, 2);
  assert.strictEqual(env.filterInput.focusCalls.length, 0);
});

test('输入清空：同步显示、清空回调与复用绑定', () => {
  const env = buildEnv(); const { nav } = makeNav(env); const seen = [];
  nav.attachInputClear(env.input, () => seen.push('a'));
  const sync = env.input._clearSync; assert.strictEqual(typeof sync, 'function');
  assert.strictEqual(env.clearBtn.hidden, true);
  env.input.value = ' abc '; env.input.dispatch('input'); assert.strictEqual(env.clearBtn.hidden, false);
  env.input.value = '   '; env.input.dispatch('keyup'); assert.strictEqual(env.clearBtn.hidden, true);
  env.input.value = 'x';
  nav.attachInputClear(env.input, () => seen.push('b'));
  assert.strictEqual(env.input._clearSync, sync);
  assert.strictEqual(env.input.l.input.length, 1); assert.strictEqual(env.clearBtn.l.click.length, 1);
  let extra = 0; env.input.addEventListener('input', () => { extra++; });
  env.clearBtn.click();
  assert.strictEqual(env.input.value, ''); assert.strictEqual(env.clearBtn.hidden, true);
  assert.deepStrictEqual(plain(seen), ['b']); assert.strictEqual(env.input.focusCalls.length, 1); assert.strictEqual(extra, 0);
  assert.doesNotThrow(() => nav.attachInputClear(env.loose, () => {})); assert.strictEqual(env.loose._clearSync, undefined);
});

test('回到顶部：阈值、平滑滚动与缺图', () => {
  const env = buildEnv(); const { nav } = makeNav(env); nav.bind();
  assert.ok(!env.toTop.classList.contains('show'));
  env.main.scrollTop = 400; env.main.dispatch('scroll'); assert.ok(!env.toTop.classList.contains('show'));
  env.main.scrollTop = 401; env.main.dispatch('scroll'); assert.ok(env.toTop.classList.contains('show'));
  env.toTop.click(); assert.deepStrictEqual(env.main.scrolled, { top: 0, behavior: 'smooth' }); assert.strictEqual(env.main.scrollTop, 0);
  env.main.dispatch('scroll'); assert.ok(!env.toTop.classList.contains('show'));
  assert.strictEqual(env.images.length, 1); assert.strictEqual(env.images[0].src, 'static/to-top.png');
  env.images[0].onerror(); assert.ok(env.toTop.classList.contains('no-img'));
});

let failed = 0;
for (const [s, n] of results) { if (s === 'FAIL') failed++; console.log(s + ' ' + n); }
if (failed) { console.error(`\n${failed} 个用例失败`); process.exit(1); }
console.log('\nNODE OK');
