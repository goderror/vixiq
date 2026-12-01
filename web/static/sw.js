/* Vixiq 离线壳 Service Worker
   策略: 网络优先, 失败回退缓存。本地服务通常秒开, 网络优先可保证升级后立刻用新资源;
   缓存只在断网/隧道断开时兜底显示上一次的页面壳。API 请求一律不缓存。 */
const CACHE = 'vixiq-shell-20261201r';
const SHELL = [
  '/',
  '/static/style.css',
  '/static/management-toolbar.css',
  '/static/app.js',
  '/static/wallpaper-admin.js',
  '/static/management-drawer-state.js',
  '/static/management-toolbar.js',
  '/static/favicon.svg',
  '/static/icons/icon-192.png',
  '/static/icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/unlock') return;

  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match('/')));
    return;
  }
  if (url.pathname.startsWith('/static/') || url.pathname === '/manifest.webmanifest') {
    // 忽略 ?v= 版本参数命中同一份缓存, 但请求优先走网络
    const key = new Request(url.origin + url.pathname, { method: 'GET' });
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE).then((cache) => cache.put(key, copy));
          }
          return resp;
        })
        .catch(() => caches.match(key))
    );
  }
});
