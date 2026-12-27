/* 영진플로링 멀티툴 PWA Service Worker — 정적 앱 셸만 캐시하며 API/인증 응답은 절대 캐시하지 않음 */
const CACHE_NAME = 'youngjin-multitool-v5.1.22.3';
const SHELL_ASSETS = [
  './index.html',
  './help.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        SHELL_ASSETS.map((asset) =>
          fetch(new Request(asset, { cache: 'reload' })).then((res) => {
            if (!res || !res.ok) throw new Error('Precache failed: ' + asset);
            return cache.put(asset, res);
          }),
        ),
      ),
    ),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k.startsWith('youngjin-multitool-v') && k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 외부 도메인 및 sw.js 자체는 Service Worker가 가로채지 않음
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;
  if (url.pathname.endsWith('/sw.js')) return;

  const navigate = req.mode === 'navigate';
  const navTarget = url.pathname.endsWith('/help.html') ? './help.html' : './index.html';
  const cacheTarget = navigate ? navTarget : req;
  const revalidate = navigate || /\.(html|js|json)$/.test(url.pathname);
  const cached = caches.match(cacheTarget, {cacheName: CACHE_NAME}).catch(() => null);
  const update = cached.then(hit => {
    if (hit && !revalidate) return null;
    const networkReq = revalidate ? new Request(navigate ? navTarget : req, {cache:'no-cache'}) : req;
    return fetch(networkReq).catch(() => null);
  });
  const write = update.then(res => {
    if (!res?.ok) return;
    const copy = res.clone();
    return caches.open(CACHE_NAME).then(cache => cache.put(cacheTarget, copy));
  });
  event.waitUntil(write.catch(() => {}));
  event.respondWith(cached.then(hit => hit || update.then(res => res || Response.error())));
});
