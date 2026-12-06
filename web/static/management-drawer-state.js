(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ManagementDrawerState = factory().ManagementDrawerState;
  }
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  // 无 DOM 依赖的菜单开合状态机。
  // mode: auto = 随滚动; pinned = 保持展开（用户显式选择）。
  // compact = true 表示正式菜单收起。
  // 随滚动模式：向上真实滚到顶自然展开；向下真实滚动超过 high 收起。
  // 显式收起时若正在顶部，记录 collapsedAtTop，等待下一轮明确向上意图再展开。
  class ManagementDrawerState {
    constructor({ high = 160, low = 80 } = {}) {
      this.high = high;
      this.low = low;
      this.mode = 'auto';
      this.compact = false;
      this.lastTop = 0;
      this.intent = 0;
      this.layout = false;
      this.collapsedAtTop = false;
    }

    setMode(mode, top = 0) {
      this.mode = mode === 'pinned' ? 'pinned' : 'auto';
      this.compact = false;
      this.lastTop = top;
      this.intent = 0;
      this.layout = false;
      this.collapsedAtTop = false;
    }

    // 方向输入：-1 向上，1 向下，0 无意图。
    // 顶部短列表没有滚动事件；顶部上拉具体由控制器做跟手/阻尼，这里只记录意图。
    input(direction, top) {
      this.intent = direction < 0 ? -1 : direction > 0 ? 1 : 0;
      return false;
    }

    // 已在顶部且菜单自动收起时，才允许跟手拉动 (滚轮/手指)。
    canPull(top = this.lastTop) {
      if (this.layout || this.mode === 'pinned' || !this.compact) return false;
      return Number(top) <= 2;
    }

    // 滚动回调：只凭真实滚动方向与意图自动开合，布局钳制不改变状态。
    scroll(top, { focusedExtra = false } = {}) {
      const delta = top - this.lastTop;
      this.lastTop = top;
      if (this.layout) return false;
      if (this.mode === 'pinned') return false;

      if (this.compact) {
        // 收起后不再「滚到顶就展开」: 到顶后要继续主动上拉，
        // 由控制器的跟手阻尼达到阈值才展开 (避免滑到顶就弹菜单)。
        return false;
      }

      // 向下真实滚动超过阈值才收起
      if (delta > 0 && top > this.high && this.intent > 0 && !focusedExtra) {
        this._collapse(false);
        return true;
      }
      return false;
    }

    // 按钮：
    // auto 收起 -> 展开并固定；auto 展开 -> 固定展开；pinned -> 收起并恢复随滚动。
    toggle(top) {
      if (this.mode === 'pinned') {
        this.mode = 'auto';
        this._collapse(top <= 2);
        return true;
      }
      if (this.compact) {
        this.mode = 'pinned';
        this._expand();
        return true;
      }
      this.mode = 'pinned';
      return true;
    }

    // Home / 回到顶部等明确动作：仅自动模式需要展开。
    expand() {
      if (this.mode === 'pinned' || !this.compact) return false;
      this._expand();
      return true;
    }

    beginLayout() {
      this.layout = true;
      this.intent = 0;
    }

    settle(top) {
      this.lastTop = top;
      this.layout = false;
      this.intent = 0;
    }

    reset(mode, top = 0) {
      this.setMode(mode, top);
    }

    _expand() {
      this.compact = false;
      this.collapsedAtTop = false;
    }

    _collapse(atTop) {
      this.compact = true;
      this.collapsedAtTop = !!atTop;
    }
  }

  return { ManagementDrawerState };
});
