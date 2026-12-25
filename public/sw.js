const CACHE_PREFIX = 'imthereader-shell-';
const META_CACHE_NAME = 'imthereader-sw-meta';
const ACTIVE_CACHE_KEY = '/__imthereader_active_cache__';
const PREVIOUS_CACHE_KEY = '/__imthereader_previous_cache__';
const CACHE_TOKEN = '__IMTHEREADER_SW_CACHE__';
const CACHE_NAME = CACHE_TOKEN.startsWith('__')
  ? 'imthereader-shell-v1'
  : CACHE_TOKEN;

const PRECACHE_CONCURRENCY = 12;

const SCOPE_URL = self.registration.scope;
const toScopedUrl = (path) => new URL(path, SCOPE_URL).toString();

function isHtmlContentType(contentType) {
  return contentType.includes('text/html') || contentType.includes('application/xhtml+xml');
}

function isCacheableResponse(url, destination, response) {
  if (!response || !response.ok || response.type !== 'basic' || response.redirected) {
    return false;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const pathname = url.pathname.toLowerCase();

  if (
    destination === 'document' ||
    pathname === '/' ||
    pathname.endsWith('/') ||
    pathname.endsWith('.html')
  ) {
    return isHtmlContentType(contentType);
  }

  // Never allow HTML SPA fallback documents to be cached under any non-document URL.
  if (isHtmlContentType(contentType)) {
    return false;
  }

  if (
    destination === 'script' ||
    destination === 'worker' ||
    pathname.endsWith('.js') ||
    pathname.endsWith('.mjs')
  ) {
    return contentType.includes('javascript') || contentType.includes('ecmascript');
  }

  if (destination === 'style' || pathname.endsWith('.css')) {
    return contentType.includes('text/css');
  }

  if (destination === 'font' || /\.(woff2?|ttf|otf)$/.test(pathname)) {
    return (
      contentType.includes('font/') ||
      contentType.includes('application/font') ||
      contentType.includes('application/octet-stream') ||
      contentType === ''
    );
  }

  if (pathname.endsWith('.svg')) {
    return contentType.includes('image/svg+xml');
  }

  if (destination === 'image' || /\.(png|jpe?g|webp|gif|ico)$/.test(pathname)) {
    return contentType.startsWith('image/');
  }

  if (pathname.endsWith('.webmanifest') || pathname.endsWith('.json')) {
    return contentType.includes('json') || contentType.includes('manifest');
  }

  if (pathname.includes('/assets/')) {
    return contentType !== '';
  }

  return true;
}

function isCriticalPrecachePath(filePath) {
  const lower = filePath.toLowerCase();
  return (
    lower === 'index.html' ||
    lower === 'manifest.webmanifest' ||
    lower === 'icon.svg' ||
    (lower.startsWith('assets/') && (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.css')))
  );
}

async function fetchAndCache(cache, assetUrl, destination) {
  const url = new URL(assetUrl);
  const response = await fetch(assetUrl, {
    cache: 'no-cache',
    credentials: 'same-origin',
  });
  if (!isCacheableResponse(url, destination, response)) {
    throw new Error(
      `Invalid response (${response.status}, ${response.headers.get('content-type') || 'no content-type'}) for ${url.pathname}`
    );
  }
  await cache.put(assetUrl, response.clone());
  return response;
}

async function fetchWithConcurrency(items, concurrency, worker) {
  let index = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (index < items.length) {
        const current = items[index];
        index += 1;
        await worker(current);
      }
    }
  );
  await Promise.all(runners);
}

async function readMetaValue(key) {
  try {
    const metaCache = await caches.open(META_CACHE_NAME);
    const res = await metaCache.match(toScopedUrl(key));
    if (!res) return null;
    const text = (await res.text()).trim();
    return text || null;
  } catch {
    return null;
  }
}

async function writeMetaValue(key, value) {
  const metaCache = await caches.open(META_CACHE_NAME);
  if (!value) {
    await metaCache.delete(toScopedUrl(key));
    return;
  }
  await metaCache.put(
    toScopedUrl(key),
    new Response(value, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      const criticalFiles = new Set(['index.html', 'manifest.webmanifest', 'icon.svg']);
      const optionalFiles = new Set();

      const manifestRes = await fetch(toScopedUrl('precache-manifest.json'), {
        cache: 'no-cache',
        credentials: 'same-origin',
      });
      if (!manifestRes.ok) {
        throw new Error(`Failed to fetch precache-manifest.json (${manifestRes.status})`);
      }
      const manifestCt = (manifestRes.headers.get('content-type') || '').toLowerCase();
      if (!manifestCt.includes('json')) {
        throw new Error(`Unexpected content-type for precache-manifest.json: ${manifestCt}`);
      }
      const files = await manifestRes.json();
      if (!Array.isArray(files)) {
        throw new Error('precache-manifest.json must be an array of asset paths.');
      }

      for (const file of files) {
        if (typeof file !== 'string' || !file.trim()) continue;
        const normalized = file.trim().replace(/^\/+/, '');
        if (isCriticalPrecachePath(normalized)) {
          criticalFiles.add(normalized);
        } else {
          optionalFiles.add(normalized);
        }
      }

      // Critical shell assets MUST succeed with valid content types;
      // otherwise abort install so a broken SW never replaces a working one.
      await fetchWithConcurrency(
        Array.from(criticalFiles),
        PRECACHE_CONCURRENCY,
        async (file) => {
          const assetUrl = toScopedUrl(file);
          const lower = file.toLowerCase();
          const dest = lower.endsWith('.html')
            ? 'document'
            : lower.endsWith('.css')
              ? 'style'
              : lower.endsWith('.js') || lower.endsWith('.mjs')
                ? 'script'
                : lower.endsWith('.svg')
                  ? 'image'
                  : '';
          const res = await fetchAndCache(cache, assetUrl, dest);
          if (lower === 'index.html') {
            await cache.put(toScopedUrl('./'), res.clone());
          }
        }
      );

      // Optional assets (primarily font subsets) install best-effort with bounded concurrency.
      await fetchWithConcurrency(
        Array.from(optionalFiles),
        PRECACHE_CONCURRENCY,
        async (file) => {
          try {
            await fetchAndCache(cache, toScopedUrl(file), '');
          } catch (err) {
            console.warn('[sw] Optional precache skipped:', file, err);
          }
        }
      );

      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const priorActive = await readMetaValue(ACTIVE_CACHE_KEY);
      const keep = new Set([CACHE_NAME]);
      if (priorActive && priorActive.startsWith(CACHE_PREFIX) && priorActive !== CACHE_NAME) {
        keep.add(priorActive);
        await writeMetaValue(PREVIOUS_CACHE_KEY, priorActive);
      }
      await writeMetaValue(ACTIVE_CACHE_KEY, CACHE_NAME);

      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && !keep.has(key))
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
          const networkResponse = await fetch(url.href, {
            cache: 'no-cache',
            credentials: 'same-origin',
          });
          if (isCacheableResponse(url, 'document', networkResponse)) {
            await cache.put(toScopedUrl('index.html'), networkResponse.clone());
            await cache.put(toScopedUrl('./'), networkResponse.clone());
          }
          return networkResponse;
        } catch {
          return (
            (await cache.match(toScopedUrl('index.html'), { ignoreVary: true })) ||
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
      if (cached && isCacheableResponse(url, request.destination, cached)) {
        return cached;
      }
      if (cached) {
        // Evict any previously poisoned entry immediately.
        await cache.delete(request, { ignoreVary: true });
        await cache.delete(url.href, { ignoreVary: true });
      }

      try {
        const response = await fetch(request);
        if (isCacheableResponse(url, request.destination, response)) {
          await cache.put(request, response.clone());
          return response;
        }

        // During a deploy transition, Pages SPA fallback may return 200 text/html for a
        // removed hashed asset. Never cache or serve that HTML as JS/CSS/font.
        const isAssetPath = url.pathname.includes('/assets/');
        const ct = (response.headers.get('content-type') || '').toLowerCase();
        if (isAssetPath && isHtmlContentType(ct)) {
          const previousCacheName = await readMetaValue(PREVIOUS_CACHE_KEY);
          if (previousCacheName && previousCacheName !== CACHE_NAME) {
            const prevCache = await caches.open(previousCacheName);
            const prevMatch =
              (await prevCache.match(request, { ignoreVary: true })) ||
              (await prevCache.match(url.href, { ignoreVary: true }));
            if (prevMatch && isCacheableResponse(url, request.destination, prevMatch)) {
              return prevMatch;
            }
          }
          return new Response('Asset not found', {
            status: 404,
            statusText: 'Not Found',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }

        return response;
      } catch {
        const previousCacheName = await readMetaValue(PREVIOUS_CACHE_KEY);
        if (previousCacheName && previousCacheName !== CACHE_NAME) {
          const prevCache = await caches.open(previousCacheName);
          const prevMatch =
            (await prevCache.match(request, { ignoreVary: true })) ||
            (await prevCache.match(url.href, { ignoreVary: true }));
          if (prevMatch && isCacheableResponse(url, request.destination, prevMatch)) {
            return prevMatch;
          }
        }
        return Response.error();
      }
    })()
  );
});
