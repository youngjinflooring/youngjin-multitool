/* 영진플로링 멀티툴 PWA Service Worker — 정적 앱 셸만 캐시하며 API/인증 응답은 절대 캐시하지 않음 */
const CACHE_NAME = 'youngjin-multitool-v4.5.4';
const SHELL_ASSETS = [
  './',
  './index.html',
  './config.js',
  './pwa-bridge.js',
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
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)),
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
  // 외부 도메인(Apps Script API, Google 로그인 등)은 Service Worker가 가로채지 않음
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;

  // HTML/JS/config는 캐시 우선 표시 후 백그라운드 최신화(Stale-While-Revalidate)로 현장 체감 속도 개선
  if (
    req.mode === 'navigate' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.json')
  ) {
    const cacheMatchOpts =
      req.mode === 'navigate'
        ? { cacheName: CACHE_NAME, ignoreSearch: true }
        : { cacheName: CACHE_NAME };
    event.respondWith(
      caches.match(req, cacheMatchOpts).then((cached) => {
        const cacheTarget = req.mode === 'navigate' ? './index.html' : req;
        const networkUpdate = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(cacheTarget, copy));
            }
            return res;
          })
          .catch(() => null);
        if (cached) {
          event.waitUntil(networkUpdate);
          return cached;
        }
        return networkUpdate.then((res) => res || (req.mode === 'navigate' ? caches.match('./index.html', { cacheName: CACHE_NAME }) : Response.error()));
      }),
    );
    return;
  }

  // 아이콘 등 정적 리소스는 캐시 우선
  event.respondWith(
    caches.match(req, { cacheName: CACHE_NAME }).then(
      (hit) =>
        hit ||
        fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy));
            }
            return res;
          })
          .catch(() => Response.error()),
    ),
  );
});
