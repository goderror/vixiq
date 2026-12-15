'use strict';

// 使用实际 SSE 与 /api/dirty 的 { rev, scopes: { 域名: { rev, ids } } } 格式。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../web/static/common/common-events.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
function dirty(rev, ...keys) {
  const scopes = Object.fromEntries(keys.map(key => [key, { rev, ids: ['*'] }]));
  return { type: 'dirty', rev, scopes };
}

function harness({ noSSE = false, authors } = {}) {
  const timeouts = new Set(), intervals = new Set();
  const streams = [], requests = [], messages = [], refreshed = [], batches = [];
  let paints = 0;
  class Stream {
    constructor(url) {
      assert.equal(url, '/api/events');
      streams.push(this);
    }
    close() { this.closed = true; }
  }
  const sandbox = {
    EventSource: noSSE ? undefined : Stream,
    setTimeout(fn, ms) { assert.equal(ms, 350); timeouts.add(fn); return fn; },
    clearTimeout(fn) { timeouts.delete(fn); },
    setInterval(fn, ms) { assert.equal(ms, 20000); intervals.add(fn); return fn; },
    clearInterval(fn) { intervals.delete(fn); },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'common/common-events.js' });
  const refreshByScope = {
    pages: () => refreshed.push('pages'),
    artworks: () => refreshed.push('artworks'),
    authors: () => { refreshed.push('authors'); return authors?.(); },
    stats: () => refreshed.push('stats'),
    bad: true,
  };
  const events = sandbox.VixiqEvents.create({
    api(url) {
      return new Promise((resolve, reject) => requests.push({ url, resolve, reject }));
    },
    handleEvent(data) {
      messages.push(data);
      if (data.type === 'dirty') events.onDirty(data);
    },
    refreshByScope,
    afterFlush(scopes) { batches.push([...scopes]); },
    paintSmartRefresh() { paints++; },
  });
  events.start();
  return {
    events, streams, requests, messages, refreshed, batches, timeouts, intervals,
    get paints() { return paints; },
    push(payload) { streams.at(-1).onmessage({ data: JSON.stringify(payload) }); },
    poll() { for (const fn of [...intervals]) fn(); },
    async tick() {
      for (const fn of [...timeouts]) { timeouts.delete(fn); fn(); }
      await settle();
    },
  };
}

async function run() {
  // 重复启动、无效消息、非刷新事件、原生重连。
  const h = harness();
  h.events.start();
  assert.equal(h.streams.length, 1);
  assert.equal(h.intervals.size, 1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, '/api/dirty?since=0');
  h.streams[0].onmessage({ data: '{' });
  h.push({ type: 'log' });
  assert.deepEqual(h.messages.map(m => m.type), ['log']);
  h.streams[0].onerror?.({});
  assert.equal(h.streams.length, 1);

  // 按首次到达的顺序刷新，每个视图只执行一次。快照不能修改内部集合。
  h.push(dirty(7, 'authors', 'pages', 'bad', 'toString', 'unknown'));
  h.push(dirty(8, 'artworks', 'authors'));
  const snapshot = h.events.pendingScopes();
  assert.deepEqual([...snapshot], ['authors', 'pages', 'artworks']);
  snapshot.length = 0;
  assert.equal(h.timeouts.size, 1);
  assert.equal(h.refreshed.length, 0);
  assert.ok(h.paints > 0);
  await h.tick();
  assert.deepEqual(h.refreshed, ['authors', 'artworks']);
  assert.deepEqual(h.batches, [['authors', 'artworks']]);
  assert.deepEqual([...h.events.pendingScopes()], []);

  // 迟到的启动基线不刷新旧数据，也不回退新版号。
  h.requests[0].resolve(dirty(6, 'stats'));
  await settle();
  await h.tick();
  assert.equal(h.batches.length, 1);
  h.poll();
  h.poll();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].url, '/api/dirty?since=8');
  h.push(dirty(11, 'pages'));
  h.requests[1].resolve(dirty(10, 'stats'));
  await settle();
  await h.events.flushDirty();
  await h.tick();
  assert.deepEqual(h.batches, [['authors', 'artworks'], ['artworks', 'stats']]);
  h.poll();
  // 11 先到、补查 10 后，连续段 9-11 一起确认，游标推进到 11。
  assert.equal(h.requests[2].url, '/api/dirty?since=11');

  // 隐藏页面时撤销订阅和计时器。恢复时补查，旧订阅、旧请求全部失效。
  const oldMessage = h.streams[0].onmessage;
  h.push(dirty(12, 'authors'));
  h.events.stop();
  assert.ok(h.streams[0].closed);
  assert.equal(h.intervals.size + h.timeouts.size, 0);
  h.events.start();
  assert.equal(h.streams.length, 2);
  // 12 相对已确认游标 11 连续，游标推进到 12。
  assert.equal(h.requests[3].url, '/api/dirty?since=12');
  oldMessage({ data: JSON.stringify(dirty(99, 'pages')) });
  h.requests[2].resolve(dirty(100, 'pages'));
  await settle();
  h.poll();
  assert.equal(h.requests.length, 4);
  h.requests[3].resolve(dirty(14, 'stats'));
  await settle();
  await h.tick();
  assert.deepEqual(h.batches, [['authors', 'artworks'], ['artworks', 'stats'], ['authors', 'stats']]);
  // 恢复后只接受本次补查的 14，不能跳至旧订阅的 99 或旧请求的 100。
  h.poll();
  assert.equal(h.requests.length, 5);
  assert.equal(h.requests[4].url, '/api/dirty?since=14');
  h.events.stop();

  // 连续 SSE 才能推进游标；跳号后补查用旧游标取完整快照并恢复遗漏域。
  const gap = harness();
  assert.equal(gap.requests[0].url, '/api/dirty?since=0');
  gap.requests[0].resolve(dirty(10, 'stats'));
  await settle();
  await gap.tick();
  assert.deepEqual(gap.batches, []);
  // 漏收 11（authors），只收到 12（artworks）。
  gap.push(dirty(12, 'artworks'));
  await gap.tick();
  assert.deepEqual(gap.batches, [['artworks']]);
  gap.poll();
  assert.equal(gap.requests.at(-1).url, '/api/dirty?since=10');
  gap.requests.at(-1).resolve({
    type: 'dirty',
    rev: 12,
    scopes: { authors: { rev: 11, ids: ['*'] }, artworks: { rev: 12, ids: ['*'] } },
  });
  await settle();
  await gap.tick();
  // authors 补回，artworks 已处理到 12 不再重复。
  assert.deepEqual(gap.batches, [['artworks'], ['authors']]);
  gap.poll();
  assert.equal(gap.requests.at(-1).url, '/api/dirty?since=12');
  // 无 rev 的旧格式事件不能被吞。
  gap.push({ type: 'dirty', scopes: { authors: {} } });
  await gap.tick();
  assert.deepEqual(gap.batches, [['artworks'], ['authors'], ['authors']]);
  gap.events.stop();

  // 基线 2 晚于 SSE 7/8 返回，游标不能跨越 3-6 的缺口。
  const gapBase = harness();
  gapBase.push(dirty(7, 'authors'));
  gapBase.push(dirty(8, 'authors'));
  gapBase.requests[0].resolve(dirty(2, 'pages'));
  await settle();
  await gapBase.tick();
  assert.deepEqual(gapBase.batches, [['authors']]);
  gapBase.poll();
  assert.equal(gapBase.requests.at(-1).url, '/api/dirty?since=2');
  gapBase.events.stop();

  // 同一版的推送和补查重叠时，不能在 350ms 合并窗口结束后又重画一次。
  const overlap = harness();
  overlap.requests[0].resolve(dirty(10, 'stats'));
  await settle();
  overlap.poll();
  overlap.push(dirty(11, 'authors'));
  await overlap.tick();
  overlap.requests[1].resolve(dirty(11, 'authors'));
  await settle();
  await overlap.tick();
  assert.deepEqual(overlap.batches, [['authors']]);
  overlap.poll();
  assert.equal(overlap.requests[2].url, '/api/dirty?since=11');
  // 推送倒序，先收到 13 和 14，待 12 到达时才能连续推进。
  overlap.push(dirty(14, 'stats'));
  overlap.push(dirty(13, 'authors'));
  overlap.requests[2].resolve(dirty(11));
  await settle();
  overlap.poll();
  assert.equal(overlap.requests[3].url, '/api/dirty?since=11');
  overlap.push(dirty(12, 'pages'));
  await overlap.tick();
  assert.deepEqual(overlap.batches.at(-1), ['stats', 'authors', 'artworks']);
  overlap.requests[3].resolve(dirty(12, 'pages'));
  await settle();
  await overlap.tick();
  assert.equal(overlap.batches.length, 2);
  overlap.poll();
  assert.equal(overlap.requests[4].url, '/api/dirty?since=14');
  // 快照比推送先到，也只能刷新一次。
  overlap.requests[4].resolve(dirty(15, 'authors'));
  await settle();
  await overlap.tick();
  overlap.push(dirty(15, 'authors'));
  await overlap.tick();
  assert.equal(overlap.batches.length, 3);
  assert.deepEqual(overlap.batches.at(-1), ['authors']);
  overlap.poll();
  // 服务重启后低版本事件仍生效，游标保持单调，不额外创建补查循环。
  overlap.requests[5].resolve(dirty(0));
  await settle();
  overlap.push(dirty(1, 'stats'));
  await overlap.tick();
  assert.deepEqual(overlap.batches.at(-1), ['stats']);
  assert.equal(overlap.intervals.size, 1);
  assert.equal(overlap.timeouts.size, 0);
  assert.equal(overlap.requests.length, 6);
  overlap.poll();
  assert.equal(overlap.requests[6].url, '/api/dirty?since=15');
  overlap.events.stop();

  // 不支持 SSE、首次请求失败、单域刷新失败时，其他域仍由轮询补齐。
  const fallback = harness({ noSSE: true, authors: async () => { throw Error('offline'); } });
  assert.equal(fallback.streams.length, 0);
  fallback.requests[0].reject(Error('timeout'));
  await settle();
  fallback.poll();
  assert.equal(fallback.requests[1].url, '/api/dirty?since=0');
  fallback.requests[1].resolve(dirty(1, 'authors', 'pages'));
  await settle();
  await fallback.tick();
  assert.deepEqual(fallback.refreshed, ['authors', 'artworks']);
  assert.deepEqual(fallback.batches, [['authors', 'artworks']]);
  fallback.events.stop();

  // 刷新执行到一半进入页面缓存，旧一轮不能结算，恢复后补完整批。
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const mid = harness({ authors: () => paused });
  mid.push(dirty(4, 'authors', 'stats'));
  const oldFlush = mid.events.flushDirty();
  mid.events.stop();
  mid.events.start();
  release();
  await oldFlush;
  assert.equal(mid.batches.length, 0);
  await mid.tick();
  assert.deepEqual(mid.batches, [['authors', 'stats']]);
  mid.events.stop();
}

run().then(() => console.log('NODE OK'), err => { console.error(err); process.exitCode = 1; });
