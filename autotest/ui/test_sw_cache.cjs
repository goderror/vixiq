const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const origin = 'https://vixiq.invalid';
const staticDir = path.resolve(__dirname, '../../web/static');
const swFile = path.join(staticDir, 'sw.js');
const htmlFile = path.join(staticDir, 'index.html');
const swSource = fs.readFileSync(swFile, 'utf8');
// 读取原始 index.html；app.js 基础版本用于真实缓存名
const rawHtml = fs.readFileSync(htmlFile, 'utf8');
const baseVersionMatch = rawHtml.match(/\/static\/app\.js\?v=([^"'&\s]+)/);
assert.ok(baseVersionMatch, 'index.html 应包含 app.js 版本号');
const appBaseVersion = baseVersionMatch[1];
// 模拟版本后缀，与 web/system/pages.py 一致
const simulatedHtml = rawHtml.replace(
  /((?:app\.js|style\.css|wallpaper-admin\.js)\?v=[\w.-]+)/g,
  '$1-1730000000-1730000001-1730000002'
);
// --stdin 时直接读取标准输入，不做任何额外替换
const html = process.argv.includes('--stdin') ? fs.readFileSync(0, 'utf8') : simulatedHtml;
let homepage = html;
const markup = html.replace(/<!--[\s\S]*?-->/g, '');
const assetUrls = [...markup.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi)].map((m) => m[1] || m[2]).filter((u) => /^\/static\/[^?#]+\.(?:css|js)\?v=[^&]+$/.test(u));
const assetPaths = assetUrls.map((u) => new URL(u, origin).pathname);
assert.equal(new Set(assetPaths).size, assetUrls.length, 'index.html 静态资源路径不应重复');
// 以实际静态目录核对页面资源，避免另存一份容易漏更新的文件清单。
const expectedPaths = fs.readdirSync(staticDir, { recursive: true })
  .filter((p) => p !== 'sw.js' && /\.(js|css)$/.test(p))
  .map((p) => '/static/' + p.split(path.sep).join('/'));
assert.deepEqual([...assetPaths].sort(), expectedPaths.sort(), '首页应加载全部页面脚本与样式');
const wallpaperPath = '/static/wallpaper/wallpaper-admin.js';
const wallpaperUrl = assetUrls.find((url) => url.startsWith(wallpaperPath + '?v='));
assert.ok(wallpaperUrl?.startsWith(wallpaperPath + '?v=' + appBaseVersion + '-'), '壁纸入口应保留首页动态版本后缀');
const malformedPaths = [
  '/static/common/../wrong.js',
  '/static/%2e%2e/wrong.js',
  '/static/common//wrong.css',
  '/static/common/deep/wrong.js',
  '/static/common/%2Fwrong.js',
];
const keyOf = (r) => new URL(typeof r === 'string' ? r : r.url, origin).href;

// 缓存 Map：name -> Map<完整URL, Response>
const stores = new Map();
const listeners = {};
const fetchCalls = [];
let online = true;
let failedAsset = null;

// 预置旧版与无关缓存
stores.set('vixiq-shell-20000101a', new Map());
stores.set('other-app', new Map().set(origin + '/', new Response('WRONG-OTHER-HOME')).set(origin + '/static/app.js?v=new', new Response('WRONG-OTHER-JS')).set(origin + '/static/style.css?v=new', new Response('WRONG-OTHER-CSS')));

const storeOf = (name) => {
  if (!stores.has(name)) stores.set(name, new Map());
  return stores.get(name);
};

function makeCache(name) {
  return {
    addAll: async (reqs) => {
      const resps = await Promise.all(reqs.map((r) => fetchImpl(r).then((x) => x.clone())));
      reqs.forEach((r, i) => storeOf(name).set(keyOf(r), resps[i]));
    },
    put: async (r, res) => { storeOf(name).set(keyOf(r), res.clone()); },
    match: async (r) => { const hit = storeOf(name).get(keyOf(r)); return hit ? hit.clone() : undefined; },
  };
}

const caches = {
  open: async (name) => { storeOf(name); return makeCache(name); },
  keys: async () => [...stores.keys()],
  delete: async (name) => stores.delete(name),
  match: async (r) => {
    for (const store of stores.values()) {
      const hit = store.get(keyOf(r));
      if (hit) return hit.clone();
    }
    return undefined;
  },
};

// fakeFetch：联网返回首页 html 或完整 URL 文本，离线抛固定错误
const offlineError = new Error('offline');
function fetchImpl(input) {
  const href = new URL(typeof input === 'string' ? input : input.url, origin).href;
  fetchCalls.push(href);
  if (!online) return Promise.reject(offlineError);
  if (href === failedAsset) return Promise.reject(new Error('静态资源下载中断'));
  const isHome = href === origin + '/';
  return Promise.resolve(new Response(isHome ? homepage : href, { headers: { 'Content-Type': isHome ? 'text/html' : 'text/plain' } }));
}

const location = { origin, href: origin + '/sw.js' };
const self = {
  location,
  clients: { claim: () => Promise.resolve() },
  skipWaiting: () => Promise.resolve(),
  addEventListener: (type, fn) => { (listeners[type] || (listeners[type] = [])).push(fn); },
  caches,
  fetch: fetchImpl,
};
self.self = self;

vm.runInNewContext(swSource, {
  self, caches, location,
  clients: self.clients, skipWaiting: self.skipWaiting,
  addEventListener: self.addEventListener, fetch: fetchImpl,
  Request, Response, URL, console, Promise, Error, setTimeout, clearTimeout,
}, { filename: swFile });

async function dispatch(type, request) {
  const waits = [];
  const responds = [];
  const event = {
    waitUntil(p) { waits.push(Promise.resolve(p)); },
    respondWith(p) { responds.push(p); },
  };
  if (request) event.request = request;
  for (const fn of listeners[type] || []) fn(event);
  await Promise.all(waits);
  assert.ok(responds.length <= 1, type + ' 事件不应多次 respondWith');
  const response = responds.length ? await responds[0] : undefined;
  return { responded: responds.length > 0, response };
}

const mkReq = (url, opts) => new Request(new URL(url, origin).href, opts || {});
const bodyOf = (res) => res.clone().text();
const navReq = (url) => {
  const req = mkReq(url);
  Object.defineProperty(req, 'mode', { value: 'navigate' });
  return req;
};

async function main() {
  await dispatch('install');
  await dispatch('activate');

  const keysAfterActivate = await caches.keys();
  assert.ok(keysAfterActivate.includes('vixiq-shell-' + appBaseVersion), 'activate 后应包含基于原始 app.js 基础版本的 shell 缓存');

  // 断网后导航与全部真实静态资源应命中各自完整 URL
  online = false;
  const home = await dispatch('fetch', navReq('/'));
  assert.equal(home.responded, true, '离线导航 / 必须被拦截');
  assert.ok((await bodyOf(home.response)) === html, '首页正文必须严格等于 index.html');
  for (const rel of assetUrls) {
    const full = new URL(rel, origin).href;
    const out = await dispatch('fetch', mkReq(full));
    assert.equal(out.responded, true, '应拦截 ' + rel);
    assert.equal(out.response.ok, true, rel + ' 应命中缓存');
    assert.equal(await bodyOf(out.response), full, rel + ' 应命中自身完整 URL 正文');
  }

  // 旧版本在线取，新版本离线不可用，联网后缓存，再离线命中
  for (const base of ['/static/app.js', '/static/style.css', wallpaperPath, '/static/common/management-toolbar.css']) {
    online = true;
    const oldRes = await dispatch('fetch', mkReq(base + '?v=old'));
    assert.equal(oldRes.responded, true);
    assert.equal(oldRes.response.ok, true);
    assert.equal(await bodyOf(oldRes.response), origin + base + '?v=old');

    online = false;
    const miss = await dispatch('fetch', mkReq(base + '?v=new'));
    assert.equal(miss.responded, true, base + ' 离线应被拦截');
    if (miss.response) assert.equal(miss.response.ok, false, base + ' 离线新版本不得返回成功响应');

    online = true;
    const fresh = await dispatch('fetch', mkReq(base + '?v=new'));
    assert.equal(fresh.responded, true);
    assert.equal(await bodyOf(fresh.response), origin + base + '?v=new');

    online = false;
    const cached = await dispatch('fetch', mkReq(base + '?v=new'));
    assert.equal(cached.responded, true);
    assert.equal(cached.response.ok, true);
    assert.equal(await bodyOf(cached.response), origin + base + '?v=new', base + ' 离线应命中新正文');
  }

  // 子目录资源只命中完整版本，无动态后缀的基础版本不可回退到另一版本。
  const baseOnly = await dispatch('fetch', mkReq(wallpaperPath + '?v=' + appBaseVersion));
  assert.equal(baseOnly.responded, true);
  assert.equal(baseOnly.response.ok, false, '缺少动态后缀时不得命中完整版本');

  // 导航回退不得读取 other-app，再次确认首页正文
  online = false;
  const homeAgain = await dispatch('fetch', navReq('/'));
  assert.equal(homeAgain.responded, true);
  assert.ok((await bodyOf(homeAgain.response)) === html, '导航回退不得命中 other-app 首页');

  // 安装失败场景：密码表单页不得被安装，且旧缓存不被覆盖
  online = true;
  const passwordPage = '<link rel="icon" href="/static/favicon.svg?v=login"><form action="/unlock"><input type="password"></form>';
  homepage = passwordPage;
  const installCallsBefore = fetchCalls.length;
  await assert.rejects(dispatch('install'), (err) => err !== offlineError, '安装必须因密码页被拒绝，不得正常 resolve 或以模拟断网失败');
  assert.ok(fetchCalls.some((u, i) => i >= installCallsBefore && u === origin + '/'), '安装必须请求首页 GET');
  assert.equal(homepage, passwordPage, '本次 fetchImpl 实际返回密码页');
  homepage = html;
  online = false;
  const homeAfterFailedInstall = await dispatch('fetch', navReq('/'));
  assert.equal(homeAfterFailedInstall.responded, true);
  assert.ok((await bodyOf(homeAfterFailedInstall.response)) === html, '失败安装不得覆盖旧缓存首页');

  // 新首页已经拿到，但子目录脚本下载失败，不能提前替换可用的旧首页。
  const nextUrl = wallpaperPath + '?v=next';
  homepage = html.replace(wallpaperUrl, nextUrl);
  failedAsset = origin + nextUrl;
  online = true;
  await assert.rejects(dispatch('install'), /静态资源下载中断/);
  failedAsset = null;
  online = false;
  const previousHome = await dispatch('fetch', navReq('/'));
  assert.ok((await bodyOf(previousHome.response)) === html, '部分资源下载失败必须保留旧首页');
  const previousScript = await dispatch('fetch', mkReq(wallpaperUrl));
  assert.equal(await bodyOf(previousScript.response), origin + wallpaperUrl, '旧首页引用的脚本应可继续使用');

  // 合法首页里混入一个非法路径也必须整批拒绝，保留原有离线壳。
  for (const bad of malformedPaths) {
    const tag = bad.endsWith('.css') ? '<link rel="stylesheet" href="' + bad + '?v=1">' : '<script src="' + bad + '?v=1"></script>';
    homepage = html + tag;
    online = true;
    const calls = fetchCalls.length;
    await assert.rejects(dispatch('install'), /静态资源路径/, '非法路径不得安装: ' + bad);
    assert.deepEqual(fetchCalls.slice(calls), [origin + '/'], '非法路径不得触发资源下载');
    online = false;
    const h = await dispatch('fetch', navReq('/'));
    assert.ok((await bodyOf(h.response)) === html, '失败安装不得覆盖旧缓存首页: ' + bad);
  }
  homepage = html;

  // 以下请求必须未被拦截，也不得触发网络或写入缓存
  const unhandled = [
    mkReq('/api/img'),
    mkReq('/api/local-img'),
    mkReq('/api/library/list'),
    navReq('/api/img'),
    navReq('/unlock'),
    mkReq('https://else.invalid/static/app.js'),
    mkReq('/static/app.js', { method: 'POST' }),
  ];
  // 使用原始地址，避免测试里的 Request 构造器提前折叠路径。
  for (const bad of malformedPaths) {
    unhandled.push({ method: 'GET', url: origin + bad + '?v=1' });
  }
  online = true;
  const callsBefore = fetchCalls.length;
  const snap = () => [...stores].map(([n, s]) => [n, [...s.keys()]]);
  const before = snap();
  for (const req of unhandled) {
    const out = await dispatch('fetch', req);
    assert.equal(out.responded, false, '不应拦截 ' + req.url);
  }
  assert.deepEqual(snap(), before, '未拦截请求不得进入缓存');
  assert.equal(fetchCalls.length, callsBefore, '未拦截请求不得触发 fetch');

  // other-app 保留且旧缓存被清理
  const names = [...stores.keys()];
  assert.ok(names.includes('other-app'), '应保留 other-app');
  assert.ok(!names.includes('vixiq-shell-20000101a'), '应删除旧 vixiq-shell-20000101a');
  assert.ok(names.some((n) => n.startsWith('vixiq-shell-')), '应保留新的 shell 缓存');
  assert.equal(await (await (await caches.open('other-app')).match('/')).text(), 'WRONG-OTHER-HOME');
  console.log('NODE OK');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
