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

interface TestServerOptions {
  redirectIndexHtml?: boolean;
  failOptionalFont?: string;
  poisonCriticalJs?: boolean;
}

async function startCloudflarePagesSimServer(options: TestServerOptions = {}): Promise<{
  origin: string;
  requestedPaths: string[];
  setServeTransitionChunk: (serve: boolean) => void;
  close: () => Promise<void>;
}> {
  const blocks = parseHeadersBlocks(HEADERS_FILE);
  const globalHeaders = blocks.get('/*') ?? {};
  const assetHeaders = blocks.get('/assets/*') ?? {};
  const requestedPaths: string[] = [];
  let serveTransitionChunk = false;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    requestedPaths.push(reqUrl.pathname);

    for (const [k, v] of Object.entries(globalHeaders)) res.setHeader(k, v);
    const routeHeaders = blocks.get(reqUrl.pathname);
    if (routeHeaders) {
      for (const [k, v] of Object.entries(routeHeaders)) res.setHeader(k, v);
    } else if (reqUrl.pathname.startsWith('/assets/')) {
      for (const [k, v] of Object.entries(assetHeaders)) res.setHeader(k, v);
    }

    // Exact Cloudflare Pages Pretty URLs behavior: hardcoded 308 redirect from /index.html -> /
    if (options.redirectIndexHtml && reqUrl.pathname === '/index.html') {
      res.writeHead(308, { Location: '/' });
      res.end();
      return;
    }

    if (
      (reqUrl.pathname === '/assets/transition-chunk.js' ||
        reqUrl.pathname === '/assets/legacy-stats-chunk.js') &&
      serveTransitionChunk
    ) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.writeHead(200);
      res.end('export const ok = true;');
      return;
    }

    if (options.failOptionalFont && reqUrl.pathname === `/${options.failOptionalFont}`) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.writeHead(200);
      res.end('<!doctype html><html><body>SPA fallback</body></html>');
      return;
    }

    if (options.poisonCriticalJs && /^\/assets\/StatsPage-.*\.js$/.test(reqUrl.pathname)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.writeHead(200);
      res.end('<!doctype html><html><body>SPA fallback for JS</body></html>');
      return;
    }

    let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';

    const filePath = path.resolve(DIST_DIR, relPath);
    if (
      !filePath.startsWith(DIST_DIR) ||
      !fs.existsSync(filePath) ||
      fs.statSync(filePath).isDirectory()
    ) {
      // Cloudflare Pages SPA fallback: 200 OK text/html for missing paths.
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
    requestedPaths,
    setServeTransitionChunk: (serve) => {
      serveTransitionChunk = serve;
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test.describe('Phase 2G — Production Stability (Cloudflare Pages 308, SW Hardening & Nested-Route F5)', () => {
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

  test('SW installs cleanly under Cloudflare Pages 308 /index.html -> / and handles direct F5 on every route', async ({
    browser,
  }) => {
    const server = await startCloudflarePagesSimServer({ redirectIndexHtml: true });
    try {
      const routes = [
        '#/',
        '#/library',
        '#/stats',
        '#/notes',
        '#/settings',
        '#/book/missing-book-id',
        '#/read/missing-book-id',
      ];

      // 1. Fresh context directly loading and F5-reloading every nested route under Pages 308 behavior
      for (const hash of routes) {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => {
          if (m.type() === 'error') errors.push(m.text());
        });

        try {
          await page.goto(`${server.origin}/${hash}`, { waitUntil: 'load' });
          await expect
            .poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state), {
              timeout: 15_000,
            })
            .toBe('activated');
          await page.reload({ waitUntil: 'load' });
          await page.waitForTimeout(250);
          await expect(page.getByTestId('app-error-boundary')).toHaveCount(0);
          expect(errors).toEqual([]);
        } finally {
          await ctx.close();
        }
      }

      // Confirm SW never fetched /index.html directly (avoids Cloudflare Pages 308 redirect!)
      expect(server.requestedPaths.filter((p) => p === '/index.html')).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test('SW refuses HTML fallback under asset URLs, evicts poisoned entries, and retains legacy pre-meta cache on upgrade', async ({
    browser,
  }) => {
    const server = await startCloudflarePagesSimServer({ redirectIndexHtml: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      // Simulate a legacy v1 client (like 46ed187) that had NO imthereader-sw-meta cache
      // plus an older N-2 cache before upgrading to the new SW.
      server.setServeTransitionChunk(true);
      await page.goto(`${server.origin}/manifest.webmanifest`, { waitUntil: 'load' });
      await page.evaluate(async () => {
        const ancient = await caches.open('imthereader-shell-ancient000');
        await ancient.put(
          '/assets/ancient-chunk.js',
          new Response('export const old = true;', {
            status: 200,
            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
          })
        );
        const legacy = await caches.open('imthereader-shell-legacy001');
        await legacy.add('/assets/legacy-stats-chunk.js');
      });
      server.setServeTransitionChunk(false);

      // Now open the app so the new SW installs and activates over legacy caches
      await page.goto(server.origin, { waitUntil: 'load' });
      await expect
        .poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state), {
          timeout: 15_000,
        })
        .toBe('activated');

      // Legacy cache (most recent existing shell cache) MUST be retained for open old tabs!
      const upgradeCheck = await page.evaluate(async () => {
        const keys = await caches.keys();
        const metaCache = await caches.open('imthereader-sw-meta');
        const prevRes = await metaCache.match('/__imthereader_previous_cache__');
        const prevName = prevRes ? (await prevRes.text()).trim() : null;
        const legacyRes = await fetch('/assets/legacy-stats-chunk.js');
        return {
          hasAncient: keys.includes('imthereader-shell-ancient000'),
          hasLegacy: keys.includes('imthereader-shell-legacy001'),
          prevName,
          legacyStatus: legacyRes.status,
          legacyBody: await legacyRes.text(),
        };
      });
      expect(upgradeCheck.hasLegacy).toBe(true);
      expect(upgradeCheck.prevName).toBe('imthereader-shell-legacy001');
      expect(upgradeCheck.legacyStatus).toBe(200);
      expect(upgradeCheck.legacyBody).toContain('export const ok = true;');
      expect(upgradeCheck.hasAncient).toBe(false);

      // Missing StatsPage/BookDetailsPage/CSS/font URLs return SPA 200 text/html from Pages-like server.
      // SW MUST return 404 (never HTML) and MUST NOT cache HTML under asset URLs!
      const poisonResult = await page.evaluate(async () => {
        const targets = [
          '/assets/StatsPage-FJh-4Kio.js',
          '/assets/BookDetailsPage-DvXB0PW7.js',
          '/assets/missing-old-style.css',
          '/assets/missing-old-font.woff2',
        ];
        const statuses: Record<string, { status: number; ct: string }> = {};
        for (const t of targets) {
          const r = await fetch(t);
          statuses[t] = { status: r.status, ct: r.headers.get('content-type') || '' };
        }
        const keys = await caches.keys();
        const poisonedEntries: string[] = [];
        for (const k of keys) {
          if (!k.startsWith('imthereader-shell-')) continue;
          const c = await caches.open(k);
          for (const t of targets) {
            if (await c.match(t)) poisonedEntries.push(`${k}:${t}`);
          }
        }
        return { statuses, poisonedEntries };
      });
      for (const info of Object.values(poisonResult.statuses)) {
        expect(info.status).toBe(404);
        expect(info.ct).not.toContain('text/html');
      }
      expect(poisonResult.poisonedEntries).toEqual([]);

      // Evict any pre-existing poisoned cache entry instead of serving HTML as JS
      const evictionResult = await page.evaluate(async () => {
        const keys = await caches.keys();
        const metaCache = await caches.open('imthereader-sw-meta');
        const activeName = await (await metaCache.match('/__imthereader_active_cache__'))!.text();
        const cache = await caches.open(activeName.trim());
        await cache.put(
          '/assets/poisoned-entry.js',
          new Response('<!doctype html><html></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        );
        const res = await fetch('/assets/poisoned-entry.js');
        const stillCached = Boolean(await cache.match('/assets/poisoned-entry.js'));
        return { status: res.status, stillCached, activeExists: keys.includes(activeName.trim()) };
      });
      expect(evictionResult.activeExists).toBe(true);
      expect(evictionResult.status).toBe(404);
      expect(evictionResult.stillCached).toBe(false);
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('SW skips poisoned optional font precache cleanly and aborts install when a critical JS asset returns HTML', async ({
    browser,
  }) => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(DIST_DIR, 'precache-manifest.json'), 'utf8')
    ) as string[];
    const sampleFont = manifest.find((f) => f.endsWith('.woff2'))!;

    // 1. Optional font returns 200 text/html -> SW still activates and does NOT cache the poisoned font
    const optServer = await startCloudflarePagesSimServer({
      redirectIndexHtml: true,
      failOptionalFont: sampleFont,
    });
    const optCtx = await browser.newContext();
    const optPage = await optCtx.newPage();
    try {
      await optPage.goto(optServer.origin, { waitUntil: 'load' });
      await expect
        .poll(
          () => optPage.evaluate(async () => (await navigator.serviceWorker.ready).active?.state),
          { timeout: 15_000 }
        )
        .toBe('activated');
      const fontCached = await optPage.evaluate(async (fontPath) => {
        const meta = await caches.open('imthereader-sw-meta');
        const activeName = (await (await meta.match('/__imthereader_active_cache__'))!.text()).trim();
        const cache = await caches.open(activeName);
        return Boolean(await cache.match(`/${fontPath}`));
      }, sampleFont);
      expect(fontCached).toBe(false);
    } finally {
      await optCtx.close();
      await optServer.close();
    }

    // 2. Critical JS chunk returns 200 text/html -> SW install MUST reject (never activate broken SW!)
    const badServer = await startCloudflarePagesSimServer({
      redirectIndexHtml: true,
      poisonCriticalJs: true,
    });
    const badCtx = await browser.newContext();
    const badPage = await badCtx.newPage();
    try {
      await badPage.goto(badServer.origin, { waitUntil: 'load' });
      await badPage.waitForTimeout(1500);
      const swState = await badPage.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        return {
          hasActive: Boolean(reg?.active),
        };
      });
      expect(swState.hasActive).toBe(false);
    } finally {
      await badCtx.close();
      await badServer.close();
    }
  });

  test('nested-route F5 stale chunk triggers one-shot vite:preloadError reload, then falls back to ErrorBoundary preserving local data', async ({
    browser,
  }) => {
    const server = await startCloudflarePagesSimServer({ redirectIndexHtml: true });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    try {
      // Seed persistent local marker
      await page.goto(`${server.origin}/`, { waitUntil: 'load' });
      await page.evaluate(() => {
        localStorage.setItem('imthereader-stability-marker', 'keep-me-nested');
      });

      // 1. First load of #/stats hits stale chunk returning 200 text/html (SPA fallback).
      //    vite:preloadError triggers exactly ONE automatic reload; second load serves real StatsPage chunk!
      let statsRequests = 0;
      await page.route('**/assets/StatsPage-*.js', (route) => {
        statsRequests += 1;
        if (statsRequests === 1) {
          return route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><html></html>',
          });
        }
        return route.continue();
      });

      await page.goto(`${server.origin}/#/stats`, { waitUntil: 'load' });
      await expect(page.getByRole('heading', { name: /Reading Statistics/i })).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByTestId('app-error-boundary')).toHaveCount(0);
      expect(statsRequests).toBe(2);
      expect(
        await page.evaluate(() => localStorage.getItem('imthereader-stability-marker'))
      ).toBe('keep-me-nested');

      // 2. If another nested route chunk (#/book/missing-id) fails persistently inside cooldown,
      //    do NOT reload-loop; render ErrorBoundary cleanly preserving local data and recover on manual Reload.
      await page.unroute('**/assets/StatsPage-*.js');
      await page.route('**/assets/BookDetailsPage-*.js', (route) =>
        route.fulfill({
          status: 404,
          contentType: 'text/plain',
          body: 'Not found',
        })
      );

      let extraReloads = 0;
      page.on('load', () => {
        extraReloads += 1;
      });
      await page.goto(`${server.origin}/#/book/missing-id`, { waitUntil: 'load' });
      const boundary = page.getByTestId('app-error-boundary');
      await expect(boundary).toBeVisible({ timeout: 10_000 });
      await expect(boundary.getByText(/completely safe/i)).toBeVisible();
      await expect(boundary.getByRole('button', { name: /Reload page/i })).toBeVisible();
      await page.waitForTimeout(300);
      expect(extraReloads).toBe(0);
      expect(
        await page.evaluate(() => localStorage.getItem('imthereader-stability-marker'))
      ).toBe('keep-me-nested');

      // Clear fault and verify clicking Reload page recovers cleanly
      await page.unroute('**/assets/BookDetailsPage-*.js');
      await boundary.getByRole('button', { name: /Reload page/i }).click();
      await expect(page.getByTestId('app-error-boundary')).toHaveCount(0);
    } finally {
      await context.close();
      await server.close();
    }
  });
});
