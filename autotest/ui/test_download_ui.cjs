// 真实下载模块配合模拟请求、DOM 和手动计时器。禁止访问下载器或真实数据。
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');
const noop = () => {};
function element(dataset = {}) {
  const handlers = {}, classes = new Set();
  return {
    dataset, disabled: false, innerHTML: '', textContent: '',
    classList: {
      add: v => classes.add(v), remove: v => classes.delete(v), contains: v => classes.has(v),
      toggle(k, on) { if (on ?? !classes.has(k)) classes.add(k); else classes.delete(k); },
    },
    addEventListener(k, fn) { assert.ok(!handlers[k], '重复监听 ' + k); handlers[k] = fn; },
    click(data) { return handlers.click({target:{closest: () => element(data)}}); },
    removeAttribute(k) { if (k === 'data-cart-aid') delete dataset.cartAid; },
    querySelector: () => null,
  };
}
const nodes = {}, timers = new Map(), messages = [], window = {};
const $ = k => nodes[k] ||= element();
const btn = element({ cartAid: '7', workAction: 'cart' });
const document = { querySelectorAll: s => s.includes('data-cart-aid') ? [btn] : [] };
function create(name, deps) {
  const file = path.join(__dirname, '../../web/static/download', name + '.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    window, document, confirm: () => true,
    clearTimeout: id => timers.delete(id),
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
  });
  return window['Vixiq' + name.split('-').map(s => s[0].toUpperCase() + s.slice(1)).join('')].create({
    $, esc: String, toast: (msg, type) => messages.push(type), apiErr: r => r?.error, ...deps,
  });
}
async function checkCart() {
  const reads = [];
  const status = create('download-status', { api: () => new Promise(resolve => reads.push(resolve)) });
  const old = status.decorateCartButtons(document);
  status.markQueued('7');
  reads[0]({ works: {7:'none'}, authors:{} });
  await old;
  assert.equal(btn.disabled, true);
  const latest = status.decorateCartButtons(document, true);
  reads[1]({ works: {7:'partial'}, authors:{} });
  await latest;
  assert.equal(btn.disabled, false);
  assert.match(btn.textContent, /补全/);
  const posts = [], starts = [];
  let response;
  const cart = create('shopping-cart', { markQueued: status.markQueued,
    api: async (url, options) => { posts.push(JSON.parse(options.body)); return response; },
    autoStartDownload: async () => starts.push(true) });
  response = {status:'error', error:'拒绝'};
  await cart.addArtworkToCart({artwork_id:'7'});
  assert.equal(messages.at(-1), 'err');
  response = {status:'ignored', reason:'in_queue'};
  await cart.addAuthorToCart({author_id:'44', name:'作者'});
  assert.equal(starts.length, 0);
  assert.equal(posts[1].item_type, 'author_all');
  response = {status:'ok', reason:'added'};
  const pages = [0,1,2].map(page_num => ({page_num}));
  const picked = new Set([0,1]);
  const pick = () => cart.addPages({ pns:[0,1,1,9], pages, blocked:p => !p.page_num,
    aid:'7', art:{page_count:8}, picked, renderStrip:noop });
  await Promise.all([pick(),pick()]);
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[2].pages,[1]);
  assert.equal(posts[2].page_count,8);
  assert.equal(picked.size,0);
  assert.equal(pages[1].status,'in_queue');
  assert.equal(starts.length,1);
  const expired = status.decorateCartButtons(document,true);
  reads[2]({works:{7:'expired'},authors:{}});
  await expired;
  assert.equal(btn.dataset.sourcesAction,'sourceSearch');
  assert.equal(btn.dataset.workAction,undefined);
}
async function checkTasks() {
  const reads = [], actions = [];
  const progress = create('download-progress', {refreshCart:noop});
  progress.updateOverallProgress(2,2,'完成');
  progress.updateOverallProgress(0,3,'新批次');
  assert.equal(timers.size,0);
  assert.match($('#dl-progress-text').textContent,/0\/3/);
  let answer = {status:'error',error:'拒绝'};
  const tasks = create('download-tasks', { $$:()=>[], progress, fmtTime:String, imgSrc:String,
    decorateCartButtons:noop, api(url, opts) {
      if (!opts) return new Promise(resolve => reads.push(resolve));
      actions.push(url);
      return answer;
    } });
  tasks.bind();
  tasks.bind();
  const first = tasks.refreshCart(), second = tasks.refreshCart();
  const row = {id:1,status:'running',title:'测试任务'};
  reads[1]({items:[row]});
  await second;
  reads[0]({items:[]});
  await first;
  assert.equal($('#cart-badge').textContent,1);
  assert.equal($('#dl-run').disabled,true);
  progress.updateItemProgress(1,1,4,'下载中');
  $('#cart-prog-1').textContent = '';
  $('#task-order').click();
  assert.match($('#cart-prog-1').textContent,/25%/);
  await $('#dl-stop').click();
  assert.equal(messages.at(-1),'err');
  answer = {status:'stopping'};
  const stop = $('#dl-stop').click();
  await new Promise(resolve=>setImmediate(resolve));
  reads[2]({items:[{...row,status:'pending'}]});
  await stop;
  assert.equal($('#dl-run').disabled,false);
  answer = {status:'error',error:'拒绝'};
  await $('#dl-run').click();
  assert.equal($('#dl-run').disabled,false);
  await $('#cart-table').click({taskAction:'retry',id:'1'});
  assert.equal(actions.at(-1),'/api/cart/1/retry');
  assert.equal(messages.at(-1),'err');
  assert.equal($('#dl-stop').disabled,true);
  assert.equal(timers.size,0);
  // 只重试 #1，#2 留在 pending 不应锁死开始按钮。
  answer = {status:'ok',item_id:1};
  const retry = $('#cart-table').click({taskAction:'retry',id:'1'});
  await new Promise(resolve=>setImmediate(resolve));
  const waiting = {id:2,status:'pending'};
  reads[3]({items:[row,waiting]});
  await retry;
  assert.equal($('#dl-run').disabled,true);
  const last = tasks.refreshCart();
  reads[4]({items:[{...row,status:'done'},waiting]});
  await last;
  assert.equal($('#dl-run').disabled,false);
  assert.equal(timers.size,0);
}
checkCart().then(checkTasks).then(()=>console.log('NODE OK')).catch(e=>{
  console.error(e);
  process.exitCode=1;
});
