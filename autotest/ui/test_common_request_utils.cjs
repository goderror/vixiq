'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const timers = new Map();
const context = vm.createContext({
  window: {}, AbortController,
  document: {
    querySelector: sel => ({ sel }),
    querySelectorAll: sel => ({ length: 2, 0: sel, 1: 'second' }),
    getElementById: id => ({ id }),
  },
  setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
  clearTimeout(fn) { timers.delete(fn); },
});
for (const name of ['common/common-utils.js', 'common/common-request.js']) {
  const file = path.resolve(__dirname, '../../web/static', name);
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: name });
}
const { VixiqUtils: u, VixiqRequest } = context.window;
const reply = (status, body) => ({ status, ok: status < 400, json: async () => body });
const invalid = (status) => ({ ...reply(status), json: async () => { throw new SyntaxError('非 JSON'); } });

function testUtils() {
  assert.equal(u.$('#a').sel, '#a');
  const nodes = u.$$('.b');
  assert.ok(Array.isArray(nodes));
  assert.deepEqual(Array.from(nodes), ['.b', 'second']);
  assert.equal(u.opById(null), null);
  assert.equal(u.opById(nodes), nodes);
  for (const id of ['a', '#a']) assert.equal(u.opById(id).id, 'a');
  assert.equal(u.esc(null), '');
  assert.equal(u.esc(0), '0');
  assert.equal(u.esc('<&>"\''), '&lt;&amp;&gt;&quot;&#39;');
  assert.equal(u.fmtTime(''), '');
  assert.equal(u.fmtTime(null), '');
  assert.equal(u.fmtTime('2026-12-14T05:06:07.999Z'), '2026/12/14 05:06:07');
  for (const bad of [null, NaN, -1]) assert.equal(u.fmtSize(bad), '');
  for (const [bytes, expected] of [[0, '0 B'], [1023, '1023 B'], [1024, '1.0 KB'],
    [1536, '1.5 KB'], [2 ** 20, '1.00 MB'], [2 ** 30, '1.00 GB']]) {
    assert.equal(u.fmtSize(bytes), expected);
  }
}

async function testRequest() {
  const calls = [];
  let response;
  const { api, apiErr } = VixiqRequest.create({
    fetchImpl(url, options) { calls.push({ url, options }); return response; },
  });
  const options = { method: 'POST', body: 'b' };
  const item = { a: 1 };
  response = reply(200, item);
  assert.equal(await api('/x?a=1', options), item);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/x?a=1');
  assert.equal(calls[0].options, options);

  // 非 2xx 仍返回可用的业务错误对象，由调用方判断错误原因。
  const conflict = { status: 'error', error: 'E', message: 'M', msg: 'V' };
  response = reply(409, conflict);
  const result = await api('/c');
  assert.equal(result, conflict);
  assert.equal(apiErr(result), 'E');
  assert.equal(apiErr({ status: 'error', message: 'M', msg: 'V' }), 'M');
  assert.equal(apiErr({ locked: true, msg: 'V' }), 'V');
  for (const bad of [null, { status: 'error' }]) assert.equal(apiErr(bad), '操作失败（服务端未返回原因）');
  assert.equal(apiErr({ ok: true }), '');
  for (const empty of [null, false, 0, '', undefined]) {
    response = reply(500, empty);
    await assert.rejects(api('/e'), /HTTP 500/);
  }
  response = invalid(503);
  await assert.rejects(api('/n'), /HTTP 503/);
  response = invalid(200);
  assert.equal(await api('/n'), null);
  response = reply(200, false);
  assert.equal(await api('/f'), false);
  const networkError = new TypeError('network');
  response = Promise.reject(networkError);
  await assert.rejects(api('/x'), e => e === networkError);
}

async function testRequestJson() {
  const calls = [];
  let response;
  const { requestJson } = VixiqRequest.create({
    fetchImpl(url, options) { calls.push({ url, options }); return response; },
  });
  const options = { method: 'POST', body: 'payload' };
  const payload = { a: 1 };
  response = reply(200, payload);
  const ok = await requestJson('/p', options);
  assert.equal(ok.resp, response);
  assert.equal(ok.data, payload);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/p');
  assert.equal(calls[0].options, options);

  // 非 2xx: 不抛错, 原样返回 resp 与解析后的 JSON
  const conflict = { status: 'error', error: 'E' };
  response = reply(409, conflict);
  const bad = await requestJson('/c');
  assert.equal(bad.resp, response);
  assert.equal(bad.data, conflict);

  // 非 JSON: data 为 null, 仍返回原 resp
  response = invalid(503);
  const invalidRes = await requestJson('/n');
  assert.equal(invalidRes.resp, response);
  assert.equal(invalidRes.data, null);

  // 网络失败: 异常原样抛出
  const networkError = new TypeError('network');
  response = Promise.reject(networkError);
  await assert.rejects(requestJson('/x'), e => e === networkError);
}

async function testTimeout() {
  let response = reply(200, 'ok');
  let signal;
  const { opFetchJson, opWithTimeout } = VixiqRequest.create({
    fetchImpl(url, options) { signal = options.signal; return response; },
  });
  assert.equal(await opFetchJson('/task'), 'ok');
  assert.equal(timers.size, 0);
  response = invalid(200);
  assert.equal(await opFetchJson('/task'), null);
  response = invalid(503);
  await assert.rejects(opFetchJson('/task'), /HTTP 503/);
  assert.equal(timers.size, 0);

  // 收到响应头之后触发中止，不能把读取响应体时的超时当作一般的非 JSON。
  response = { ok: true, json: () => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('terminated')));
  }) };
  const reading = opFetchJson('/task', 72);
  await Promise.resolve();
  assert.deepEqual([...timers.values()], [72]);
  timers.keys().next().value();
  await assert.rejects(reading, /任务查询超时/);
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);

  assert.equal(await opWithTimeout(Promise.resolve('done'), 34), 'done');
  assert.equal(timers.size, 0);
  const pending = opWithTimeout(Promise.resolve('late'), 34, '任务未完成');
  timers.keys().next().value();
  await assert.rejects(pending, /任务未完成/);
  assert.equal(timers.size, 0);
}

(async () => {
  testUtils();
  await testRequest();
  await testRequestJson();
  await testTimeout();
  console.log('NODE OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
