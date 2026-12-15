'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = {};
const appended = [];
const timers = new Map();
const focused = [];
let timerId = 0;
const $ = selector => selector === '.toast'
  ? appended.find(el => el.className.split(/\s+/).includes('toast'))
  : elements[selector];
const document = {
  body: { appendChild: node => appended.push(node) },
  createElement: () => ({ className: '' }),
  getElementById: id => $('#' + id),
  querySelector: $,
};
const window = { document };
const staticRoot = path.resolve(__dirname, '../../web/static');
const file = path.join(staticRoot, 'common/common-dialogs.js');
vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
  window, document,
  setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
  clearTimeout(id) { timers.delete(id); },
}, { filename: file });

for (const id of ['src-modal', 'lib-modal']) {
  elements['#' + id] = { style: { display: 'none' }, dataset: {} };
  elements['#' + id + '-title'] = {};
  elements['#' + id + '-body'] = {};
}
const sizes = new Set();
elements['#lib-modal .modal-box'] = {
  classList: { toggle(name, enabled) { enabled ? sizes.add(name) : sizes.delete(name); } },
};
const modal = $('#lib-modal');
const reveals = [], cancels = [];
const d = window.VixiqDialogs.create({
  $,
  onReveal(body) {
    assert.equal(body, $('#lib-modal-body'));
    assert.equal(modal.style.display, 'flex');
    reveals.push(body.innerHTML);
  },
  onCancel() { cancels.push(modal.style.display); },
});

// 连续提示复用节点，第二次必须重新计时。
d.toast('第一条', 'ok');
const toast = $('.toast');
assert.equal(toast.textContent, '第一条');
assert.equal(toast.className, 'toast show ok');
assert.equal(timers.get(1).ms, 2600);
d.toast('第二条', 'err');
assert.equal(appended.length, 1);
assert.equal(toast.textContent, '第二条');
assert.equal(toast.className, 'toast show err');
assert.deepEqual([...timers.keys()], [2]);
assert.equal(timers.get(2).ms, 2600);
timers.get(2).fn();
assert.equal(toast.className, 'toast');

d.openSrcModal('来源', '<p>正文</p>');
assert.equal($('#src-modal-title').textContent, '来源');
assert.equal($('#src-modal-body').innerHTML, '<p>正文</p>');
assert.equal($('#src-modal').style.display, '');
d.closeSrcModal();
assert.equal($('#src-modal').style.display, 'none');

// 重开弹窗时，旧任务无权更新新正文。
assert.ok(!d.opModalVisible());
d.openLibModal('图库', '<b>甲</b>', { lg: true });
assert.equal($('#lib-modal-title').textContent, '图库');
assert.deepEqual([...sizes], ['modal-lg']);
const first = d.opModalSeq();
assert.equal(first, 1);
assert.ok(d.opModalVisible() && d.opModalSame(first) && d.opModalSame(String(first)));
d.opClaimModal('task');
assert.ok(d.opModalMatches('task') && d.opModalMatches());
assert.ok(!d.opModalMatches('other'));
d.openLibModal('重开', '<b>乙</b>', { xl: true });
assert.deepEqual(reveals, ['<b>甲</b>', '<b>乙</b>']);
assert.deepEqual([...sizes], ['modal-xl']);
const second = d.opModalSeq();
assert.equal(second, first + 1);
assert.ok(!d.opModalMatches('task') && !d.opModalSame(first));
d.opClaimModal('current');
assert.ok(d.opModalMatches(''));

function target(id) {
  return { isConnected: true, getClientRects() { return this.hidden ? [] : [1]; },
    focus() { focused.push(id); } };
}
const opener = target('opener');
d.rememberModalFocus(opener);
modal.dataset.wallBusy = '1';
d.closeLibModal();
assert.equal(modal.style.display, 'flex');
assert.ok(d.opModalSame(second) && d.opModalMatches('current'));
assert.deepEqual(cancels, []);
assert.deepEqual(focused, []);
delete modal.dataset.wallBusy;
d.closeLibModal();
assert.deepEqual(cancels, ['flex'], '先取消，再隐藏');
assert.equal(modal.style.display, 'none');
assert.ok(!d.opModalVisible() && !d.opModalSame(second) && !d.opModalMatches());
assert.deepEqual(focused, ['opener']);

// 弹窗关闭时按元素、指定 ID、兜底按钮恢复焦点，每次记录只消费一次。
const byId = elements['#item'] = target('item');
const fallback = elements['#wf-select-all'] = target('fallback');
function closeWith(...args) {
  focused.length = 0;
  if (args.length) d.rememberModalFocus(...args);
  d.openLibModal('再次打开', '');
  d.closeLibModal();
  return focused.slice();
}
assert.deepEqual(closeWith(), []);
assert.deepEqual(closeWith(opener, 'item'), ['opener', 'item']);
assert.deepEqual(closeWith(), []);
opener.hidden = true;
assert.deepEqual(closeWith(opener), []);
opener.hidden = false;
opener.isConnected = false;
assert.deepEqual(closeWith(opener), []);
assert.deepEqual(closeWith(opener, 'item'), ['item']);
assert.deepEqual(closeWith(null, 'missing'), ['fallback']);
byId.hidden = true;
assert.deepEqual(closeWith(null, 'item'), ['fallback']);
fallback.hidden = true;
assert.deepEqual(closeWith(null, 'item'), []);

// 遮罩/按钮关闭：按下与抬起同遮罩且 click 落在遮罩才关。
function checkModalDismiss() {
  const elements = {};
  for (const prefix of ['lib', 'src']) {
    for (const suffix of ['', '-title', '-body', '-close']) {
      const listeners = {};
      elements['#' + prefix + '-modal' + suffix] = {
        style: {}, dataset: {}, listeners,
        addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
        fire(type, target = this) { for (const fn of listeners[type] || []) fn({ target }); },
      };
    }
  }
  let cancels = 0, focuses = 0;
  const dialogs = window.VixiqDialogs.create({
    $: selector => elements[selector], onReveal() {}, onCancel() { cancels++; },
  });
  const lib = elements['#lib-modal'], src = elements['#src-modal'];
  const dismiss = (mask, down = mask, up = mask) => {
    mask.fire('mousedown', down);
    mask.fire('mouseup', up);
    // 遮罩和弹窗正文间拖动时，浏览器可能将 click 派发到两者的共同祖先。
    mask.fire('click');
  };
  for (let i = 0; i < 3; i++) {
    dialogs.openLibModal('编辑', '');
    dialogs.openSrcModal('来源', '');
  }
  for (const id of ['#lib-modal', '#src-modal']) {
    const mask = elements[id], body = elements[id + '-body'];
    const shown = mask === lib ? 'flex' : '';
    for (const type of ['mousedown', 'mouseup', 'click']) assert.equal(mask.listeners[type].length, 1);
    assert.equal(elements[id + '-close'].listeners.click.length, 1);
    dismiss(mask, body, mask);
    assert.equal(mask.style.display, shown);
    dismiss(mask, mask, body);
    assert.equal(mask.style.display, shown);
    mask.fire('click');
    assert.equal(mask.style.display, shown);
  }
  dismiss(src);
  assert.equal(src.style.display, 'none');
  dialogs.openSrcModal('来源', '');
  elements['#src-modal-close'].fire('click');
  assert.equal(src.style.display, 'none');
  assert.equal(lib.style.display, 'flex');
  assert.equal(cancels, 0);

  dialogs.rememberModalFocus({ isConnected: true, getClientRects: () => [1], focus() { focuses++; } });
  lib.dataset.wallBusy = '1';
  dismiss(lib);
  elements['#lib-modal-close'].fire('click');
  assert.deepEqual([lib.style.display, cancels, focuses], ['flex', 0, 0]);
  lib.dataset.wallBusy = '';
  lib.fire('click');
  assert.equal(cancels, 0);
  dismiss(lib);
  assert.deepEqual([lib.style.display, cancels, focuses], ['none', 1, 1]);
  dialogs.openLibModal('编辑', '');
  elements['#lib-modal-close'].fire('click');
  assert.deepEqual([lib.style.display, cancels, focuses], ['none', 2, 1]);
}

// 分组弹窗从菜单打开。菜单项收起后应回到工具按钮，包括保存后重开。
async function checkGroupFocus() {
  const shared = { WFA: { busy: false, workSeq: 0, groups: [] }, WFD: null };
  const sandbox = { window, document, $, ...d, shared };
  window.addEventListener = document.addEventListener = () => {};
  elements['#wf-tools-btn'] = target('tools');
  elements['#wf-modal-content'] = { addEventListener() {} };
  elements['#wf-create-group'] = {};
  elements['#lib-modal .modal-box'].querySelector = () => target('close');
  document.activeElement = { ...target('menu item'), hidden: true, closest: () => true };
  for (const name of ['wallpaper/wallpaper-dialogs.js', 'wallpaper/wallpaper-groups.js']) {
    const src = path.join(staticRoot, name);
    vm.runInNewContext(fs.readFileSync(src, 'utf8'), sandbox, { filename: src });
  }
  const dialogs = window.VixiqWallpaperDialogs.create({ shared, $, ...d });
  const groups = window.VixiqWallpaperGroups.create({
    shared, $, ...d, wallModal: dialogs.wallModal, wallError: dialogs.wallError,
  });
  for (const reopen of [false, true]) {
    if (reopen) {
      await groups.wallGroupsManage();
      document.activeElement = null;
    }
    await groups.wallGroupsManage();
    assert.equal(modal.style.display, 'flex');
    focused.length = 0;
    dialogs.wallCancel();
    assert.equal(modal.style.display, 'none');
    assert.deepEqual(focused, ['tools']);
  }
}
checkGroupFocus().then(() => { checkModalDismiss(); console.log('NODE OK'); }).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
