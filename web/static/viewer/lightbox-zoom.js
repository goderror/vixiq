(function () {
  'use strict';

  function create() {
    // ---- 🔍 点图 1:1 放大 + 拖动平移 (本地图库查看器与远程大图弹窗共用) ----
    // 两处所需行为完全一样, 抽成一支装上, 免得改了这边忘了那边 (2026-10-20:
    // 大图的交互优化对本地图库同样生效)。调用方要保证:
    //   ① HTML 里放一个 span.lb-zoom-hint 当放大提示位 (缺了也不报错, 只是没提示);
    //   ② CSS 的 .lightbox-img-wrap.is-zoom 规则生效 —— 放大态由 CSS 把**图片元素自身**撑到
    //      自然尺寸, 于是「视口」= wrap 的 overflow:hidden, translate 才是移动视口。只写
    //      object-fit: none 是不够的: 元素盒子仍是容器尺寸, 拖动就只是把一个方块拖着走。
    //   sizeWrapFn: 调用方自己的重排 —— 按 isZoom() 取宽高额度 (放大态放开上限), 写入 wrap 的
    //               inline 尺寸, 并记下自然尺寸
    //   getNat:     取 [自然宽, 自然高] (调用方的 curNw/curNh)
    //   swipe:      未放大时的单指横滑回调 {onPrev, onNext} (手机翻页; 桌面鼠标不触发)
    const setupZoom = (lb, wrap, lay, sizeWrapFn, getNat, swipe) => {
      const hint = lb.querySelector('.lb-zoom-hint');
      let zoom = false, zx = 0, zy = 0, panFrom = null, panMoved = false, blocked = false;
      // 手机手势: swipeFrom = 未放大时的横滑起点; pointers/pinchFrom = 双指捏合
      let swipeFrom = null, pinchFrom = 0;
      const pointers = new Map();
      const pinchDist = () => {
        const a = [...pointers.values()];
        if (a.length < 2) return 0;
        return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
      };
      // 平移量是「相对居中」的偏移: 上限 = (自然 - 视口)/2; 图比视口小 → 不可拖。
      // 视口必须取 wrap 的**实际渲染尺寸**, 不能拿自然尺寸去算 (那样算出来恒为 0 → 拖不动)。
      const clampAxis = (v, view, nat) => {
        const lim = Math.max(0, (nat - view) / 2);
        return Math.min(lim, Math.max(-lim, v));
      };
      const paint = () => lay.forEach((el) => {
        el.style.transform = zoom ? `translate(-50%, -50%) translate(${zx}px, ${zy}px)` : '';
      });
      // -50%/-50% 负责把自然尺寸的大图居中 (元素 transform 的百分比按自身盒解析), 平移量叠在它后面
      const applyZoom = () => {
        lb.classList.toggle('is-zoom', zoom);   // 放大态才放开 wrap / img-wrap 的宽高上限
        wrap.classList.toggle('is-zoom', zoom);
        paint();
        if (hint) hint.textContent = zoom ? '再点图片还原 · 拖动可平移' : '点击图片放大 100%';
        sizeWrapFn();      // 额度随放大态变 → 立刻重排
      };
      const zoomTo = (on) => { zoom = !!on; zx = 0; zy = 0; applyZoom(); };
      // 视口尺寸变了 (窗口缩放 / 刚切过放大态): 重排 + 按新视口重新夹一遍平移量 (旧上限已失效)
      const resync = () => {
        sizeWrapFn();
        if (!zoom) return;
        const [nw, nh] = getNat();
        zx = clampAxis(zx, wrap.clientWidth, nw);
        zy = clampAxis(zy, wrap.clientHeight, nh);
        paint();
      };
      const panStart = (ev) => {
        // 双指捏合: 记录每根手指, 第二根落下时取消单指平移
        if (ev.pointerType !== 'mouse') {
          pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
          if (pointers.size === 2) {
            pinchFrom = pinchDist();
            panFrom = null;
            swipeFrom = null;      // 双指不是翻页手势, 别让抬起时被当成横滑
            return;
          }
        }
        if (!zoom) {
          // 未放大: 单指横滑 = 上一张 / 下一张 (手机上比点两侧小箭头顺手)
          if (ev.pointerType !== 'mouse')
            swipeFrom = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
          return;
        }
        // 鼠标只认左键; 触屏/手写笔没有 button 之分 (button 恒为 0)
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        panFrom = { x: ev.clientX, y: ev.clientY, ox: zx, oy: zy, id: ev.pointerId };
        panMoved = false;
        if (ev.pointerType === 'mouse') ev.preventDefault();   // 拖图时不要顺手选中文字
      };
      const panMove = (ev) => {
        if (pointers.has(ev.pointerId))
          pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pointers.size >= 2) {
          swipeFrom = null;
          const d = pinchDist();
          if (d > 0 && pinchFrom > 0) {
            // 双指张开 → 1:1 放大; 双指收拢 → 还原 (连续缩放交给双击/拖动, 这里只做开关)
            if (!zoom && d > pinchFrom * 1.25) { zoomTo(true); panMoved = true; }
            else if (zoom && d < pinchFrom * 0.8) { zoomTo(false); panMoved = true; }
          }
          if (ev.cancelable) ev.preventDefault();
          return;
        }
        if (!panFrom) return;
        if (panFrom.id != null && ev.pointerId != null && ev.pointerId !== panFrom.id) return;
        const dx = ev.clientX - panFrom.x, dy = ev.clientY - panFrom.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) panMoved = true;
        const [nw, nh] = getNat();
        zx = clampAxis(panFrom.ox + dx, wrap.clientWidth, nw);
        zy = clampAxis(panFrom.oy + dy, wrap.clientHeight, nh);
        paint();
        // 触屏拖动必须拦掉浏览器自己的滚动/下拉刷新 (CSS 的 touch-action:none 是双保险)
        if (ev.pointerType !== 'mouse' && ev.cancelable) ev.preventDefault();
      };
      const panEnd = (ev) => {
        if (ev && pointers.has(ev.pointerId)) pointers.delete(ev.pointerId);
        if (pointers.size < 2) pinchFrom = 0;
        // 未放大时的横滑 → 翻页 (纵滑留给页面滚动, 不抢)
        if (swipeFrom && ev && ev.pointerId === swipeFrom.id) {
          const dx = ev.clientX - swipeFrom.x, dy = ev.clientY - swipeFrom.y;
          swipeFrom = null;
          if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) {
            panMoved = true;   // 阻止随后那次 click 把图放大
            if (dx < 0) { if (swipe && swipe.onNext) swipe.onNext(); }
            else if (swipe && swipe.onPrev) swipe.onPrev();
          }
        }
        panFrom = null;
      };
      const onClick = (ev) => {
        // 点「🔒 显示」/ 刚拖完图 (panMoved) 都不算「点图放大」
        if (ev.target.closest('.lightbox-reveal') || panMoved) { panMoved = false; return; }
        if (blocked) return;     // 打码页 / 没有图: 占位图 1:1 只会露出一块小矩形
        zoomTo(!zoom);
      };
      // 统一用 Pointer Events: 鼠标与触屏(手指)走同一套平移逻辑 ——
      // 只挂 mousedown/mousemove 时, 手机上按住拖动只会滚动页面, 图一动不动 (2026-11-17 实测)。
      wrap.addEventListener('pointerdown', panStart);
      wrap.addEventListener('click', onClick);
      window.addEventListener('pointermove', panMove, { passive: false });
      window.addEventListener('pointerup', panEnd);
      window.addEventListener('pointercancel', panEnd);
      applyZoom();     // 落一次初值 (调用方还没自然尺寸时, 它自己的 sizeWrap 会早退)
      return {
        isZoom: () => zoom,
        zoomTo,
        resync,
        // 打码页(安全模式未解锁) / 没有图可放: 禁放大并收起提示; 已放大则先还原
        setBlocked: (b) => {
          blocked = !!b;
          if (hint) hint.classList.toggle('hidden', blocked);
          if (blocked && zoom) zoomTo(false);
        },
        teardown: () => {
          wrap.removeEventListener('pointerdown', panStart);
          wrap.removeEventListener('click', onClick);
          window.removeEventListener('pointermove', panMove);
          window.removeEventListener('pointerup', panEnd);
          window.removeEventListener('pointercancel', panEnd);
        },
      };
    };

    return { setupZoom };
  }

  window.VixiqLightboxZoom = { create };
})();
