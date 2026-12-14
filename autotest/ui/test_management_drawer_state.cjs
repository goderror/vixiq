'use strict';

const assert = require('assert');
const path = require('path');
const { ManagementDrawerState } = require(
  path.resolve(__dirname, '../../web/static/management-drawer-state.js')
);

function make() {
  return new ManagementDrawerState({ high: 160, low: 80 });
}

const cases = [];
function test(name, fn) { cases.push([name, fn]); }

// 1. 随滚动模式：下滑超过阈值收起；未超过保持
test('下滑超过阈值收起', () => {
  const s = make();
  assert.strictEqual(s.compact, false);
  s.input(1, 0);
  assert.strictEqual(s.scroll(120), false);
  assert.strictEqual(s.scroll(150), false);
  assert.strictEqual(s.scroll(170), true);
  assert.strictEqual(s.compact, true);
  s.scroll(260);
  assert.strictEqual(s.compact, true);
});

// 2. 收起后滚到顶不再自动展开, 交给顶部跟手阈值
test('向上滚到顶保持收起', () => {
  const s = make();
  s.input(1, 0);
  s.scroll(400);
  assert.strictEqual(s.compact, true);
  s.input(-1, 400);
  assert.strictEqual(s.scroll(160), false, '还在半途不展开');
  assert.strictEqual(s.compact, true);
  assert.strictEqual(s.scroll(0), false, '到顶也不立即展开');
  assert.strictEqual(s.compact, true);
  assert.strictEqual(s.canPull(0), true);
});

// 3. 无意图的程序化回顶不展开
test('无意图钳制不改变状态', () => {
  const s = make();
  s.input(1, 0);
  s.scroll(400);
  assert.strictEqual(s.compact, true);
  s.input(0, 400);
  assert.strictEqual(s.scroll(0), false);
  assert.strictEqual(s.compact, true, '筛选/分页钳制不能自动展开');
});

// 4. 显式在顶部收起后，等待下一轮向上意图；顶部上拉交给控制器跟手
test('顶部显式收起等待新向上意图', () => {
  const s = make();
  s.toggle(0); // auto 展开 -> 固定展开
  assert.strictEqual(s.mode, 'pinned');
  s.toggle(0); // 固定展开 -> 收起并恢复随滚动
  assert.strictEqual(s.mode, 'auto');
  assert.strictEqual(s.compact, true);
  assert.strictEqual(s.collapsedAtTop, true);
  s.input(0, 0);
  s.scroll(0);
  assert.strictEqual(s.compact, true, '静止在顶部不自动重新展开');
  assert.strictEqual(s.input(-1, 0), false, '顶部上拉由控制器做阻尼');
  assert.strictEqual(s.canPull(0), true);
  assert.strictEqual(s.expand(), true);
  assert.strictEqual(s.compact, false);
});

// 5. 固定展开时滚动不改变
test('固定展开保持', () => {
  const s = make();
  s.toggle(0);
  assert.strictEqual(s.mode, 'pinned');
  s.input(1, 0);
  assert.strictEqual(s.scroll(500), false);
  assert.strictEqual(s.compact, false);
  s.input(-1, 500);
  assert.strictEqual(s.scroll(0), false);
  assert.strictEqual(s.compact, false);
});

// 6. 布局锁不转移
test('布局锁阻止自动开合', () => {
  const s = make();
  s.input(1, 0);
  s.scroll(400);
  s.beginLayout();
  s.input(-1, 400);
  assert.strictEqual(s.scroll(0), false);
  assert.strictEqual(s.compact, true);
  s.settle(100);
  s.input(-1, 100);
  assert.strictEqual(s.scroll(0), false);
  assert.strictEqual(s.compact, true);
});

// 7. focusedExtra 阻止收起
test('focusedExtra 阻止自动收起', () => {
  const s = make();
  s.input(1, 0);
  assert.strictEqual(s.scroll(400, { focusedExtra: true }), false);
  assert.strictEqual(s.compact, false);
  assert.strictEqual(s.scroll(500), true);
  assert.strictEqual(s.compact, true);
});

// 8. 三页模式重置
test('重置按保存模式初始化', () => {
  const s = make();
  s.input(1, 0);
  s.scroll(400);
  s.reset('pinned', 0);
  assert.strictEqual(s.mode, 'pinned');
  assert.strictEqual(s.compact, false);
  s.reset('auto', 0);
  assert.strictEqual(s.mode, 'auto');
  assert.strictEqual(s.compact, false);
  assert.strictEqual(s.lastTop, 0);
});

// 9. 控制器接线：Home 回顶展开；顶部向上滚轮立即展开；向下不展开
const vm = require('node:vm');
const fs = require('node:fs');
const controller = fs.readFileSync(path.join(__dirname, '../../web/static/management-toolbar.js'), 'utf8');

function controllerFixture() {
  const state = make();
  state.mode = 'auto';
  state.compact = true;
  state.collapsedAtTop = false;
  const screen = { compact: true, paints: 0, pull: 0 };
  const context = vm.createContext({
    state, active: 'wallpapers', main: { scrollTop: 0 }, intentAt: 0,
    INTENT_TTL: 1800, document: { activeElement: { tagName: 'MAIN' } },
    Date, focusedExtra: () => false, inScrollableOverlay: () => false,
    paint: () => { screen.compact = state.compact; screen.paints++; },
    pullEligible: () => true,
    addPull: (d) => { screen.pull += d; },
    resetPull: () => { screen.pull = 0; },
  });
  for (const [from, to] of [
    ['  function setIntent(', '  function decayIntent('],
    ['  function decayIntent(', '  // ---- 滚动'],
    ['  function onWheel(', '  // ---- keydown'],
    ['  function isEditable(', '  function onKeydown('],
    ['  function onKeydown(', '  // ---- touch'],
  ]) {
    const start = controller.indexOf(from), end = controller.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    vm.runInContext(controller.slice(start, end), context);
  }
  return { state, screen, context };
}

test('控制器：Home 回顶展开', () => {
  const f = controllerFixture();
  vm.runInContext("onKeydown({key:'Home'})", f.context);
  assert.equal(f.screen.compact, false);
  assert.equal(f.screen.paints, 1);
});

test('控制器：顶部 ArrowUp 明确展开', () => {
  const f = controllerFixture();
  vm.runInContext("onKeydown({key:'ArrowUp'})", f.context);
  assert.equal(f.screen.compact, false);
  assert.equal(f.screen.paints, 1);
});

test('控制器：顶部向上滚轮先进入跟手阻尼', () => {
  const f = controllerFixture();
  vm.runInContext('onWheel({deltaY:-30,target:{},cancelable:false})', f.context);
  assert.equal(f.screen.compact, true, '轻拉不立即展开');
  assert.equal(f.screen.paints, 0);
  assert.ok(f.screen.pull > 0, '应累计跟手距离');
});

test('控制器：顶部向下滚轮不展开', () => {
  const f = controllerFixture();
  vm.runInContext('onWheel({deltaY:30,target:{}})', f.context);
  assert.equal(f.screen.compact, true);
  assert.equal(f.screen.paints, 0);
});

test('控制器：搜索框内 Home 保留编辑语义', () => {
  const f = controllerFixture();
  vm.runInContext("document.activeElement={tagName:'INPUT'};onKeydown({key:'Home'})", f.context);
  assert.equal(f.screen.compact, true);
  assert.equal(f.screen.paints, 0);
});

let failed = 0;
for (const [name, fn] of cases) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e && e.message}`);
  }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exitCode = failed === 0 ? 0 : 1;
