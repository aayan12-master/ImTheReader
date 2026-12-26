import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { test, expect, type Page } from 'playwright/test';
import { handleRelayRequest } from '../sync-server/src/index';
import type { Env } from '../sync-server/src/env';
import { createTestD1 } from '../sync-server/test/d1SqliteAdapter';

const DIST_DIR = path.resolve(process.cwd(), 'dist');
const HEADERS_FILE = path.join(DIST_DIR, '_headers');

interface ParsedHeaders {
  globalHeaders: Record<string, string>;
}

function parseCloudflareHeadersFile(filePath: string): ParsedHeaders {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const globalHeaders: Record<string, string> = {};
  let inGlobal = false;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      inGlobal = line.trim() === '/*';
      continue;
    }
    if (!inGlobal) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    globalHeaders[name] = value;
  }

  return { globalHeaders };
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

async function startDistServerWithHeaders(headers: Record<string, string>): Promise<{
  origin: string;
  servedCspHeaders: Array<{ url: string; reportOnly?: string; enforced?: string }>;
  close: () => Promise<void>;
}> {
  const servedCspHeaders: Array<{ url: string; reportOnly?: string; enforced?: string }> = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';
    const filePath = path.resolve(DIST_DIR, relPath);
    if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const fallback = path.join(DIST_DIR, 'index.html');
      const body = fs.readFileSync(fallback);
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      servedCspHeaders.push({
        url: reqUrl.pathname,
        reportOnly: String(res.getHeader('Content-Security-Policy-Report-Only') ?? ''),
        enforced: res.getHeader('Content-Security-Policy')
          ? String(res.getHeader('Content-Security-Policy'))
          : undefined,
      });
      res.writeHead(200);
      res.end(body);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
    servedCspHeaders.push({
      url: reqUrl.pathname,
      reportOnly: String(res.getHeader('Content-Security-Policy-Report-Only') ?? ''),
      enforced: res.getHeader('Content-Security-Policy')
        ? String(res.getHeader('Content-Security-Policy'))
        : undefined,
    });
    res.writeHead(200);
    res.end(fs.readFileSync(filePath));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    servedCspHeaders,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startLocalRelay(allowedOrigin: string) {
  const harness = createTestD1();
  const env: Env = {
    DB: harness.db,
    ENVIRONMENT: 'development',
    ALLOW_INSECURE_HTTP: 'true',
    ALLOWED_ORIGINS: allowedOrigin,
    RATE_LIMIT_SALT: 'csp-test-salt-0123456789abcdef0123456789abcdef',
    PAIRING_LOOKUP_SECRET: 'csp-test-lookup-secret-0123456789abcdef0123456789abcdef',
  };

  const server = http.createServer(async (req, res) => {
    const port = (server.address() as { port: number }).port;
    const fullUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(', '));
    }
    const webRes = await handleRelayRequest(
      new Request(fullUrl.toString(), {
        method: req.method ?? 'GET',
        headers,
        body: req.method === 'POST' && rawBody.byteLength > 0 ? rawBody : undefined,
      }),
      env,
      Date.now()
    );
    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(webRes.status, outHeaders);
    res.end(Buffer.from(await webRes.arrayBuffer()));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      harness.close();
    },
  };
}

// 1x1 PNG pixel bytes
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function buildCspRichEpub(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );
  zip.file('OEBPS/images/cover.png', TINY_PNG);
  zip.file('OEBPS/styles.css', 'p.styled-prose { letter-spacing: 0.01em; }');
  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" type="text/css" href="styles.css"/>
    <style type="text/css">.inline-note { font-style: italic; }</style>
  </head>
  <body>
    <h1>Chapter 1: Morning Reading</h1>
    <p class="styled-prose">Quiet light fell across the brass desk as the reader turned the crisp morning page.</p>
    <p class="inline-note">See the companion note in <a href="ch2.xhtml">Chapter 2</a>.</p>
    <p><img src="images/cover.png" alt="Embedded pixel" width="16" height="16"/></p>
    <script>window.__epubScriptRan = true;</script>
  </body>
</html>`
  );
  zip.file(
    'OEBPS/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 2</title></head>
  <body>
    <h1>Chapter 2: Evening Notes</h1>
    <p>Every careful margin note stayed private on the device without leaking scripts or styles.</p>
  </body>
</html>`
  );
  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc"><ol>
      <li><a href="ch1.xhtml">Chapter 1</a></li>
      <li><a href="ch2.xhtml">Chapter 2</a></li>
    </ol></nav>
  </body>
</html>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">csp-validation-epub-1</dc:identifier>
    <dc:title>CSP Validation Novel</dc:title>
    <dc:creator>Audit Author</dc:creator>
    <dc:language>en</dc:language>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles.css" media-type="text/css"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

interface CspViolation {
  effectiveDirective: string;
  violatedDirective: string;
  blockedURI: string;
  sourceFile: string;
  lineNumber: number;
  disposition: string;
  context: string;
}

async function attachViolationRecorder(page: Page, bucket: CspViolation[], consoleCsp: string[]) {
  await page.exposeFunction('__recordCspViolation', (v: CspViolation) => {
    bucket.push(v);
  });
  await page.addInitScript(() => {
    const rec = (globalThis as unknown as { __recordCspViolation?: (v: unknown) => void })
      .__recordCspViolation;
    document.addEventListener('securitypolicyviolation', (ev) => {
      rec?.({
        effectiveDirective: ev.effectiveDirective,
        violatedDirective: ev.violatedDirective,
        blockedURI: ev.blockedURI,
        sourceFile: ev.sourceFile,
        lineNumber: ev.lineNumber,
        disposition: ev.disposition,
        context: window === window.top ? 'top' : 'iframe',
      });
    });
  });
  page.on('console', (msg) => {
    const text = msg.text();
    if (/content security policy|security policy|\[report only\]/i.test(text)) {
      consoleCsp.push(text);
    }
  });
}

test.describe('Phase 2G — L1 CSP Report-Only Validation', () => {
  test('serves Content-Security-Policy-Report-Only (never enforcing) and validates EPUB, TXT, reader UI, sync/pairing, SW, and offline', async ({
    browser,
  }) => {
    expect(fs.existsSync(HEADERS_FILE)).toBe(true);
    const { globalHeaders } = parseCloudflareHeadersFile(HEADERS_FILE);
    const roHeader = globalHeaders['Content-Security-Policy-Report-Only'];
    expect(roHeader).toBeTruthy();
    expect(globalHeaders['Content-Security-Policy']).toBeUndefined();
    expect(roHeader).toContain("script-src 'self'");
    expect(roHeader).not.toContain("'unsafe-eval'");
    expect(roHeader).toContain('https://imthereader-sync-relay.aayansayyad168.workers.dev');

    const distServer = await startDistServerWithHeaders(globalHeaders);
    const relay = await startLocalRelay(distServer.origin);

    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const violations: CspViolation[] = [];
    const consoleCsp: string[] = [];

    try {
      await attachViolationRecorder(pageA, violations, consoleCsp);
      await attachViolationRecorder(pageB, violations, consoleCsp);

      // 1. Load production build with parsed dist/_headers & verify header delivery
      await pageA.goto(`${distServer.origin}/#/library`, { waitUntil: 'networkidle' });
      const htmlServed = distServer.servedCspHeaders.find((h) => h.url === '/' || h.url === '/index.html');
      expect(htmlServed?.reportOnly).toBe(roHeader);
      expect(htmlServed?.enforced).toBeUndefined();
      expect(distServer.servedCspHeaders.every((h) => h.enforced === undefined)).toBe(true);

      // 2. Service Worker registration & offline cache activation
      const swReady = await pageA.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return false;
        const reg = await navigator.serviceWorker.ready;
        return Boolean(reg.active);
      });
      expect(swReady).toBe(true);

      // 3. Import rich EPUB (embedded PNG cover, external CSS, inline style, internal link, blocked <script>)
      const epubBuf = await buildCspRichEpub();
      await pageA.getByRole('button', { name: 'Import Book', exact: true }).first().click();
      await pageA.locator('input[type="file"][accept*=".epub"]').setInputFiles({
        name: 'csp-novel.epub',
        mimeType: 'application/epub+zip',
        buffer: epubBuf,
      });
      await expect(pageA.getByRole('button', { name: 'Read now' })).toBeVisible({ timeout: 10_000 });
      await pageA.getByRole('button', { name: 'Read now' }).click();
      await expect(pageA.locator('iframe').first()).toBeVisible({ timeout: 10_000 });
      const epubFrame = pageA.frameLocator('iframe').first();
      await expect(epubFrame.getByText(/Quiet light fell across/i)).toBeVisible({ timeout: 10_000 });

      // Confirm inline EPUB <script> did NOT execute (sandbox="allow-same-origin")
      const epubScriptExecuted = await pageA.evaluate(() => {
        const ifr = document.querySelector('iframe');
        return Boolean(
          (ifr?.contentWindow as unknown as { __epubScriptRan?: boolean } | null)?.__epubScriptRan
        );
      });
      expect(epubScriptExecuted).toBe(false);

      // Navigate via internal link to Chapter 2, then back
      await epubFrame.getByRole('link', { name: 'Chapter 2' }).click();
      await expect(epubFrame.getByText(/Every careful margin note/i)).toBeVisible({ timeout: 10_000 });
      const returnBtn = pageA.getByRole('button', { name: /Return|Back to previous/i }).first();
      if (await returnBtn.isVisible().catch(() => false)) {
        await returnBtn.click();
        await expect(epubFrame.getByText(/Quiet light fell across/i)).toBeVisible({ timeout: 10_000 });
      }

      // Open Reader Settings (Reading Environment) & switch theme
      const envBtn = pageA.getByRole('button', { name: /Reading settings|Appearance|Reading Environment/i }).first();
      if (await envBtn.isVisible().catch(() => false)) {
        await envBtn.click();
        const darkBtn = pageA.getByRole('button', { name: /Dark/i }).first();
        if (await darkBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await darkBtn.click();
        }
        await pageA.keyboard.press('Escape');
      }

      // Open Reader Panel, add bookmark, save reflection note
      const bmBtn = pageA.getByRole('button', { name: /Bookmark/i }).first();
      if (await bmBtn.isVisible().catch(() => false)) {
        await bmBtn.click();
      }
      const panelBtn = pageA.getByRole('button', { name: /Reader Panel|Contents|Menu|Panel/i }).first();
      if (await panelBtn.isVisible().catch(() => false)) {
        await panelBtn.click();
        const notesTab = pageA.getByRole('tab', { name: /Notes|Reflection/i }).first();
        if (await notesTab.isVisible({ timeout: 1500 }).catch(() => false)) {
          await notesTab.click();
          const noteArea = pageA.locator('textarea').first();
          if (await noteArea.isVisible({ timeout: 1500 }).catch(() => false)) {
            await noteArea.fill('CSP reflection check');
          }
        }
        await pageA.keyboard.press('Escape');
      }

      // Toggle immersive fullscreen & reveal toolbar cleanly via keyboard ('t')
      const fsBtn = pageA.getByRole('button', { name: /Fullscreen|Immersive/i }).first();
      if (await fsBtn.isVisible().catch(() => false)) {
        await fsBtn.click({ timeout: 3000 }).catch(() => undefined);
        await pageA.keyboard.press('t');
        if (await fsBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await fsBtn.click({ timeout: 3000 }).catch(() => undefined);
        }
      }

      // 4. Import & read TXT book
      await pageA.goto(`${distServer.origin}/#/library`, { waitUntil: 'domcontentloaded' });
      await pageA.getByRole('button', { name: 'Import Book', exact: true }).first().click({ timeout: 5000 });
      await pageA.locator('input[type="file"][accept*=".txt"]').setInputFiles({
        name: 'CSP Plain Study.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(
          'Chapter 1: Plain\n\nCalm typography renders cleanly under strict script-src self.\n\nChapter 2: Next\n\nSecond section for navigation testing.',
          'utf8'
        ),
      });
      await expect(pageA.getByRole('button', { name: 'Read now' })).toBeVisible({ timeout: 10_000 });
      await pageA.getByRole('button', { name: 'Read now' }).click();
      await expect(pageA.getByText(/Calm typography renders cleanly/i)).toBeVisible({ timeout: 10_000 });
      await pageA.getByRole('button', { name: /Bookmark/i }).first().click().catch(() => undefined);

      // Select TXT prose & apply highlight via popover
      await pageA.evaluate(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          if (node.textContent && node.textContent.includes('Calm typography renders cleanly')) {
            const range = document.createRange();
            range.setStart(node, 0);
            range.setEnd(node, 15);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            node.parentElement?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            break;
          }
        }
      });
      const popoverBtn = pageA.locator('[data-testid="highlight-popover"] button').first();
      if (await popoverBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await popoverBtn.click();
      }

      // 5. Offline reload check with active Service Worker
      await ctxA.setOffline(true);
      await pageA.goto(`${distServer.origin}/#/library`, { waitUntil: 'domcontentloaded' });
      await expect(pageA.getByText('CSP Plain Study')).toBeVisible({ timeout: 10_000 });
      await ctxA.setOffline(false);

      // 6. Sync & device pairing check against local loopback relay
      await pageA.goto(`${distServer.origin}/#/settings`, { waitUntil: 'networkidle' });
      await pageB.goto(`${distServer.origin}/#/settings`, { waitUntil: 'networkidle' });
      await pageA.getByTestId('sync-relay-url-input').fill(relay.url);
      await pageB.getByTestId('sync-relay-url-input').fill(relay.url);
      await pageA.getByTestId('pair-generate-btn').click();
      await expect(pageA.getByTestId('pair-generated-code')).toBeVisible();
      const pairCode = (await pageA.getByTestId('pair-generated-code').innerText()).trim();
      await pageB.getByTestId('pair-join-code-input').fill(pairCode);
      await pageB.getByTestId('pair-claim-btn').click();
      await expect(pageB.getByTestId('pair-joiner-sas-panel')).toBeVisible();
      await pageA.getByTestId('pair-check-status-btn').click();
      await expect(pageA.getByTestId('pair-sas-code-a')).toBeVisible({ timeout: 10_000 });
      await expect(pageB.getByTestId('pair-sas-code-b')).toBeVisible({ timeout: 10_000 });
      await pageA.getByTestId('pair-sas-confirm-checkbox').check();
      await pageA.getByTestId('pair-approve-btn').click();
      await pageB.getByTestId('pair-join-sas-confirm-checkbox').check();
      await pageB.getByTestId('pair-join-check-btn').click();
      await expect(pageB.getByTestId('sync-status-badge')).toHaveAttribute('data-sync-status', 'synced', {
        timeout: 10_000,
      });

      // Print all observed CSP violations & console reports for audit visibility
      console.log('[csp-audit] total securitypolicyviolation events:', violations.length);
      console.log('[csp-audit] violations:', JSON.stringify(violations));
      console.log('[csp-audit] console CSP lines:', JSON.stringify(consoleCsp));

      // Filter strictly to check:
      // - Every violation MUST be disposition === 'report' (never 'enforce'!)
      for (const v of violations) {
        expect(v.disposition).toBe('report');
      }

      // Unexpected violations exclude ONLY the test-only loopback relay connect-src origin
      // (production _headers intentionally allows ONLY https://imthereader-sync-relay.aayansayyad168.workers.dev).
      const unexpected = violations.filter(
        (v) =>
          !(
            v.effectiveDirective === 'connect-src' &&
            v.blockedURI.startsWith(relay.url)
          )
      );
      expect(unexpected).toEqual([]);
    } finally {
      await ctxA.close();
      await ctxB.close();
      await relay.close();
      await distServer.close();
    }
  });
});
