/* TurnSync 서비스 워커 — 앱 셸을 캐시해 오프라인에서도 순서표를 열 수 있게 한다.
   배포 후 화면이 갱신되지 않으면 아래 VERSION 을 올리면 된다. */

const VERSION = 'turnsync-v1';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './core.js',
  './sync.js',
  './qr.js',
  './vendor/peerjs.min.js',
  './vendor/fonts/turnsync-mono.woff2',
  './icon.svg',
  './manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 화면 이동은 네트워크 우선(3초), 실패하면 캐시된 셸.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        const fresh = await fetch(request, { signal: controller.signal });
        clearTimeout(timer);
        const cache = await caches.open(VERSION);
        cache.put(new URL(request.url).pathname.endsWith('/') ? './index.html' : request, fresh.clone());
        return fresh;
      } catch {
        const cache = await caches.open(VERSION);
        return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }

  // 정적 자원은 캐시 우선 + 백그라운드 갱신.
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const cached = await cache.match(request);
    const network = fetch(request)
      .then((response) => {
        if (response.ok) cache.put(request, response.clone());
        return response;
      })
      .catch(() => null);
    return cached || (await network) || Response.error();
  })());
});
