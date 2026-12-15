/* Vixiq 离线壳 Service Worker
   策略: 网络优先, 失败回退缓存。仅缓存页面壳与同源静态资源, API/解锁等不缓存。 */
const CACHE_PREFIX = 'vixiq-shell-';
const CACHE = CACHE_PREFIX + '20261215r';
const ICONS = ['/static/icons/icon-192.png', '/static/icons/icon-512.png'];
// 仅允许根目录和一层业务目录。安装时先校验原文，避免 URL 解析折叠上级路径。
const STATIC_PATH = /^\/static\/(?:[a-z][a-z0-9-]*\/)?[A-Za-z0-9_-]+\.(?:js|css|svg|ico|png)$/;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // 只请求一次首页, 从 HTML 提取带 ?v= 的静态资源
    const resp = await fetch('/', { cache: 'reload' });
    if (!resp.ok || resp.redirected) throw new Error('首页不可用');
    const html = (await resp.clone().text()).replace(/<!--[\s\S]*?-->/g, '');
    const re = /<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["'](\/static\/[^"']+)["']/gi;
    const assets = new Set();
    for (const [, asset] of html.matchAll(re)) {
      const pathname = asset.split(/[?#]/, 1)[0];
      if (!/\.(?:js|css)$/.test(pathname) && !/\.(?:svg|ico)\?v=/.test(asset)) continue;
      if (!STATIC_PATH.test(pathname) || !/^\?v=[A-Za-z0-9-]+$/.test(asset.slice(pathname.length))) {
        throw new Error('首页静态资源路径或版本无效');
      }
      assets.add(asset);
    }
    if (![...assets].some(url => url.startsWith('/static/app.js?v='))) throw new Error('首页缺少应用脚本');
    const cache = await caches.open(CACHE);
    await cache.addAll([...assets, ...ICONS]);
    await cache.put('/', resp);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 原始 URL 与解析结果不一致(如 .. 被折叠)时跳过请求
  if (url.href !== req.url) return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/unlock') return;

  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match('/');
      return hit || Response.error();
    }));
    return;
  }
  if (STATIC_PATH.test(url.pathname) || url.pathname === '/manifest.webmanifest') {
    // 网络优先; 缓存 key 使用含全部查询参数的原始 Request, 回退仅查当前缓存
    const network = fetch(req);
    event.waitUntil(network.then((resp) => {
      if (resp && resp.ok && !resp.redirected) {
        const copy = resp.clone();
        return caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
    }).catch(() => {}));
    event.respondWith(network.catch(async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      return hit || Response.error();
    }));
  }
});
