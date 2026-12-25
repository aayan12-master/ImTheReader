import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from 'playwright/test';

const DIST_DIR = path.resolve(process.cwd(), 'dist');
const HEADERS_FILE = path.join(DIST_DIR, '_headers');

function parseHeadersBlocks(filePath: string): Map<string, Record<string, string>> {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const blocks = new Map<string, Record<string, string>>();
  let currentPath: string | null = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      currentPath = line.trim();
      if (!blocks.has(currentPath)) blocks.set(currentPath, {});
      continue;
    }
    if (!currentPath) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    blocks.get(currentPath)![name] = value;
  }

  return blocks;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

async function startSpaFallbackServer(): Promise<{
  origin: string;
  setServeTransitionChunk: (serve: boolean) => void;
  close: () => Promise<void>;
}> {
  const blocks = parseHeadersBlocks(HEADERS_FILE);
  const globalHeaders = blocks.get('/*') ?? {};
  const assetHeaders = blocks.get('/assets/*') ?? {};
  let serveTransitionChunk = false;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/assets/transition-chunk.js' && serveTransitionChunk) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.writeHead(200);
      res.end('export const ok = true;');
      return;
    }
    let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';

    for (const [k, v] of Object.entries(globalHeaders)) res.setHeader(k, v);
    const routeHeaders = blocks.get(reqUrl.pathname);
    if (routeHeaders) {
      for (const [k, v] of Object.entries(routeHeaders)) res.setHeader(k, v);
    } else if (reqUrl.pathname.startsWith('/assets/')) {
      for (const [k, v] of Object.entries(assetHeaders)) res.setHeader(k, v);
    }

    const filePath = path.resolve(DIST_DIR, relPath);
    if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // Simulate Cloudflare Pages SPA fallback: 200 OK text/html for missing paths!
      const fallback = fs.readFileSync(path.join(DIST_DIR, 'index.html'));
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.writeHead(200);
      res.end(fallback);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
    res.writeHead(200);
    res.end(fs.readFileSync(filePath));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    setServeTransitionChunk: (serve) => {
      serveTransitionChunk = serve;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test.describe('Phase 2G — Production Stability (SW Hardening, Cache Poisoning & Recovery)', () => {
  test('emits Cache-Control headers alongside report-only CSP without enforcing CSP', () => {
    expect(fs.existsSync(HEADERS_FILE)).toBe(true);
    const blocks = parseHeadersBlocks(HEADERS_FILE);
    const globalHeaders = blocks.get('/*') ?? {};
    expect(globalHeaders['Content-Security-Policy-Report-Only']).toContain("script-src 'self'");
    expect(globalHeaders['Content-Security-Policy']).toBeUndefined();

    expect(blocks.get('/')?.['Cache-Control']).toBe('no-cache');
    expect(blocks.get('/index.html')?.['Cache-Control']).toBe('no-cache');
    expect(blocks.get('/sw.js')?.['Cache-Control']).toBe('no-cache');
    expect(blocks.get('/precache-manifest.json')?.['Cache-Control']).toBe('no-cache');
    expect(blocks.get('/assets/*')?.['Cache-Control']).toBe('public, max-age=31536000, immutable');
  });

  test('SW refuses to cache HTML SPA fallback under asset URLs and preserves previous cache generation', async ({
    browser,
  }) => {
    const server = await startSpaFallbackServer();
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(server.origin, { waitUntil: 'load' });
      await expect
        .poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state), {
          timeout: 15_000,
        })
        .toBe('activated');

      // 1. Missing hashed JS/CSS returns SPA 200 text/html from Pages-like server.
      //    SW MUST return 404 (not HTML) and MUST NOT cache the HTML fallback!
      const poisonResult = await page.evaluate(async () => {
        const jsRes = await fetch('/assets/missing-old-chunk.js');
        const cssRes = await fetch('/assets/missing-old-style.css');
        const fontRes = await fetch('/assets/missing-old-font.woff2');
        const keys = await caches.keys();
        const poisonedEntries: string[] = [];
        for (const k of keys) {
          if (!k.startsWith('imthereader-shell-')) continue;
          const c = await caches.open(k);
          for (const target of [
            '/assets/missing-old-chunk.js',
            '/assets/missing-old-style.css',
            '/assets/missing-old-font.woff2',
          ]) {
            if (await c.match(target)) poisonedEntries.push(`${k}:${target}`);
          }
        }
        return {
          jsStatus: jsRes.status,
          jsCt: jsRes.headers.get('content-type') || '',
          cssStatus: cssRes.status,
          fontStatus: fontRes.status,
          poisonedEntries,
        };
      });

      expect(poisonResult.jsStatus).toBe(404);
      expect(poisonResult.jsCt).not.toContain('text/html');
      expect(poisonResult.cssStatus).toBe(404);
      expect(poisonResult.fontStatus).toBe(404);
      expect(poisonResult.poisonedEntries).toEqual([]);

      // 2. Evicts any pre-existing poisoned cache entry instead of serving HTML as JS
      const evictionResult = await page.evaluate(async () => {
        const keys = await caches.keys();
        const activeKey = keys.find((k) => k.startsWith('imthereader-shell-'))!;
        const cache = await caches.open(activeKey);
        await cache.put(
          '/assets/poisoned-entry.js',
          new Response('<!doctype html><html></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        );
        const res = await fetch('/assets/poisoned-entry.js');
        const stillCached = Boolean(await cache.match('/assets/poisoned-entry.js'));
        return { status: res.status, stillCached };
      });
      expect(evictionResult.status).toBe(404);
      expect(evictionResult.stillCached).toBe(false);

      // 3. Deployment transition safety: SW serves valid old hashed asset from retained previous cache
      //    when the new server deployment returns SPA 200 text/html for the removed chunk.
      server.setServeTransitionChunk(true);
      await page.evaluate(async () => {
        const metaCache = await caches.open('imthereader-sw-meta');
        const prevCacheName = 'imthereader-shell-prevtest';
        const prevCache = await caches.open(prevCacheName);
        await prevCache.add('/assets/transition-chunk.js');
        await metaCache.put(
          '/__imthereader_previous_cache__',
          new Response(prevCacheName, {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          })
        );
      });
      server.setServeTransitionChunk(false);
      const transitionResult = await page.evaluate(async () => {
        const res = await fetch('/assets/transition-chunk.js');
        return { status: res.status, body: await res.text() };
      });
      expect(transitionResult.status).toBe(200);
      expect(transitionResult.body).toContain('export const ok = true;');
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('guards vite:preloadError with one-shot reload (no loop) and renders ErrorBoundary with data preserved', async ({
    browser,
  }) => {
    const server = await startSpaFallbackServer();
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(server.origin, { waitUntil: 'load' });
      await expect(page.getByRole('heading').first()).toBeVisible({ timeout: 10_000 });

      // Persist a marker in IndexedDB-adjacent localStorage to confirm recovery never clears user data
      await page.evaluate(() => {
        localStorage.setItem('imthereader-stability-marker', 'keep-me');
      });

      // Dispatch vite:preloadError once -> MUST trigger exactly 1 automatic reload and set session guard
      const reloadPromise = page.waitForEvent('load', { timeout: 10_000 });
      await page.evaluate(() => {
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
      });
      await reloadPromise;

      const guardSet = await page.evaluate(() => ({
        reloadAt: Number(sessionStorage.getItem('imthereader-preload-reload-at') || '0'),
        marker: localStorage.getItem('imthereader-stability-marker'),
      }));
      expect(guardSet.reloadAt).toBeGreaterThan(0);
      expect(guardSet.marker).toBe('keep-me');

      // Dispatch vite:preloadError again immediately inside cooldown -> MUST NOT loop / MUST remain unprevented
      let reloadedAgain = false;
      page.once('load', () => {
        reloadedAgain = true;
      });
      const defaultPrevented = await page.evaluate(() => {
        const ev = new Event('vite:preloadError', { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      await page.waitForTimeout(300);
      expect(defaultPrevented).toBe(false);
      expect(reloadedAgain).toBe(false);

      // Simulate missing lazy chunk (SettingsPage) returning 404 in a fresh SW-bypassed context
      // -> ErrorBoundary renders cleanly (no blank page!) and preserves user data.
      const fallbackCtx = await browser.newContext({ serviceWorkers: 'block' });
      const fallbackPage = await fallbackCtx.newPage();
      try {
        await fallbackPage.route('**/assets/SettingsPage-*.js', (route) =>
          route.fulfill({
            status: 404,
            contentType: 'text/plain',
            body: 'Not found',
          })
        );
        await fallbackPage.goto(`${server.origin}/`, { waitUntil: 'load' });
        await fallbackPage.evaluate(() => {
          localStorage.setItem('imthereader-stability-marker', 'keep-me-eb');
          sessionStorage.setItem('imthereader-preload-reload-at', String(Date.now()));
        });
        await fallbackPage.goto(`${server.origin}/#/settings`, { waitUntil: 'load' });
        const boundary = fallbackPage.getByTestId('app-error-boundary');
        await expect(boundary).toBeVisible({ timeout: 10_000 });
        await expect(boundary.getByText(/completely safe/i)).toBeVisible();
        await expect(boundary.getByRole('button', { name: /Reload page/i })).toBeVisible();
        expect(
          await fallbackPage.evaluate(() => localStorage.getItem('imthereader-stability-marker'))
        ).toBe('keep-me-eb');

        // Clear fault and verify clicking Reload page recovers cleanly
        await fallbackPage.unroute('**/assets/SettingsPage-*.js');
        await boundary.getByRole('button', { name: /Reload page/i }).click();
        await expect(fallbackPage.getByTestId('sync-devices-section')).toBeVisible({
          timeout: 10_000,
        });
      } finally {
        await fallbackCtx.close();
      }
    } finally {
      await context.close();
      await server.close();
    }
  });
});
