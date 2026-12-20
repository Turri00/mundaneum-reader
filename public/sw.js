const CACHE_NAME = 'mundaneum-shell-__BUILD_ID__';
const APP_SHELL = './';
const PRECACHE_ASSETS = ['__PRECACHE_ASSETS__'];

self.addEventListener('install', (event) => {
  const shellRequest = new Request(new URL(APP_SHELL, self.registration.scope), { cache: 'reload' });
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll([
    shellRequest, ...PRECACHE_ASSETS.map((path) => new URL(path, self.registration.scope).href),
  ])));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key.startsWith('mundaneum-shell-') && key !== CACHE_NAME)
        .map((key) => caches.delete(key)),
    )).then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    const freshNavigation = new Request(request, { cache: 'no-cache' });
    event.respondWith(fetch(freshNavigation).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(APP_SHELL, copy)));
      }
      return response;
    }).catch(async () => (await caches.match(request)) ?? (await caches.match(APP_SHELL))));
    return;
  }

  event.respondWith(caches.match(request).then((cached) => cached ?? fetch(request).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)));
    }
    return response;
  })));
});
