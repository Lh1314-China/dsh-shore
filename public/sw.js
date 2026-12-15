/* 随身岸 Service Worker（0.8.0）
 * - push / notificationclick：系统通知（正文已由服务端按 RFC8291 加密，event.data.json() 读出）。
 * - 离线壳（network-first）：只缓存同源静态壳文件；绝不缓存 /api/*、/auth、/__ping、/sw.js。
 *   数据永远走网络（no-store）；离线时只回退到上次缓存的壳页面/静态资源。
 */
// 缓存名必须与 index.html / app.js 的 `?v=` 资源版本号保持一致（发版时一起改，测试 pwa-c1 有一致性断言）。
const SHELL_CACHE = 'shore-shell-20261215-3000';
const SHELL_PATHS = [
  '/',
  '/index.html',
  '/app.js',
  '/ui-logic.js',
  '/outbox.js',
  '/markdown.js',
  '/style.css',
  '/manifest.webmanifest',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/icon-512.png',
];
const SHELL_SET = new Set(SHELL_PATHS);

self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys
        .filter((k) => k.startsWith('shore-shell-') && k !== SHELL_CACHE)
        .map((k) => caches.delete(k)));
    } catch { /* ignore */ }
    await self.clients.claim();
  })());
});

function isExcluded(pathname) {
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  if (pathname === '/auth' || pathname.startsWith('/auth/')) return true;
  if (pathname === '/__ping') return true;
  if (pathname === '/sw.js') return true;
  return false;
}

async function networkFirst(request, url, cacheKeyPath, fallbackPath) {
  const cache = await caches.open(SHELL_CACHE);
  const cacheUrl = new URL(cacheKeyPath, url.origin).href;
  const fallbackUrl = new URL(fallbackPath || cacheKeyPath, url.origin).href;
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok && fresh.type === 'basic') {
      try { await cache.put(cacheUrl, fresh.clone()); } catch { /* ignore */ }
    }
    return fresh;
  } catch (err) {
    const cached = await cache.match(cacheUrl);
    if (cached) return cached;
    if (fallbackUrl !== cacheUrl) {
      const fallback = await cache.match(fallbackUrl);
      if (fallback) return fallback;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  const pathname = url.pathname;
  if (isExcluded(pathname)) return; // /api/*、/auth、/__ping、/sw.js 一律不拦
  const isNavigate = request.mode === 'navigate';
  if (isNavigate) {
    event.respondWith(networkFirst(request, url, SHELL_SET.has(pathname) ? pathname : '/index.html', '/index.html'));
    return;
  }
  if (!SHELL_SET.has(pathname)) return; // 其他路径不拦截
  event.respondWith(networkFirst(request, url, pathname, pathname));
});

self.addEventListener('push', (event) => {
  let data = null;
  try { data = event.data ? event.data.json() : null; } catch { data = null; }
  const title = (data && data.title) || '助手在找你';
  const options = {
    body: (data && data.body) || '点开看看随身岸',
    tag: (data && data.tag) || 'shore',
    renotify: true,
    icon: './apple-touch-icon.png',
    badge: './apple-touch-icon.png',
    data: { url: (data && data.url) || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      try {
        await c.focus();
        if (c.url && c.url.includes('#')) return;
      } catch { /* ignore */ }
    }
    return clients.openWindow(target);
  })());
});
