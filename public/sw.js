const CACHE_PREFIX = 'imthereader-shell-';
const CACHE_TOKEN = '__IMTHEREADER_SW_CACHE__';
const CACHE_NAME = CACHE_TOKEN.startsWith('__')
  ? 'imthereader-shell-v1'
  : CACHE_TOKEN;

const SCOPE_URL = self.registration.scope;
const toScopedUrl = (path) => new URL(path, SCOPE_URL).toString();

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const precacheUrls = new Set([
        toScopedUrl('./'),
        toScopedUrl('index.html'),
        toScopedUrl('manifest.webmanifest'),
        toScopedUrl('icon.svg'),
      ]);

      try {
        const manifestRes = await fetch(toScopedUrl('precache-manifest.json'), {
          cache: 'no-cache',
        });
        if (manifestRes.ok) {
          const files = await manifestRes.json();
          if (Array.isArray(files)) {
            for (const file of files) {
              if (typeof file === 'string' && file.trim()) {
                precacheUrls.add(toScopedUrl(file));
              }
            }
          }
        }
      } catch {
        // Ignore if manifest is unavailable; runtime caching handles visited assets
      }

      await Promise.all(
        Array.from(precacheUrls).map((assetUrl) =>
          cache.add(assetUrl).catch(() => undefined)
        )
      );

      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith('/@vite') ||
    url.pathname.startsWith('/v1/') ||
    url.pathname.includes('node_modules/.vite') ||
    url.pathname.endsWith('/sw.js') ||
    url.pathname.endsWith('/precache-manifest.json')
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
          const networkResponse = await fetch(request);
          if (networkResponse.ok && networkResponse.type === 'basic') {
            cache.put(toScopedUrl('index.html'), networkResponse.clone());
          }
          return networkResponse;
        } catch {
          return (
            (await cache.match(request, {
              ignoreSearch: true,
              ignoreVary: true,
            })) ||
            (await cache.match(toScopedUrl('index.html'), {
              ignoreVary: true,
            })) ||
            (await cache.match(toScopedUrl('./'), { ignoreVary: true })) ||
            Response.error()
          );
        }
      })()
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached =
        (await cache.match(request, { ignoreVary: true })) ||
        (await cache.match(url.href, { ignoreVary: true }));
      if (cached) return cached;

      try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          cache.put(request, response.clone());
        }
        return response;
      } catch {
        return Response.error();
      }
    })()
  );
});
