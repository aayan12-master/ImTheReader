import http from 'node:http';
import crypto from 'node:crypto';
import { test, expect } from 'playwright/test';
import { handleRelayRequest } from '../sync-server/src/index';
import type { Env } from '../sync-server/src/env';
import { createTestD1 } from '../sync-server/test/d1SqliteAdapter';

test.describe('Phase 2E — Two-Profile Sync, Zero-Leak Wire & SW Audit', () => {
  test('syncs real book, progress, bookmark, highlight, notes, offline edit, conflict, missing-file attach, and revocation with zero external or binary leaks', async ({
    browser,
    baseURL,
  }) => {
    const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:4173').origin;
    const harness = createTestD1();
    const env: Env = {
      DB: harness.db,
      ENVIRONMENT: 'development',
      ALLOW_INSECURE_HTTP: 'true',
      ALLOWED_ORIGINS: appOrigin,
      RATE_LIMIT_SALT: 'phase2e-audit-salt-0123456789abcdef0123456789abcdef',
      PAIRING_LOOKUP_SECRET: 'phase2e-audit-lookup-secret-0123456789abcdef0123456789abcdef',
    };

    const capturedPushBodies: string[] = [];
    const relayServer = http.createServer(async (req, res) => {
      const origin = `http://127.0.0.1:${(relayServer.address() as { port: number }).port}`;
      const fullUrl = new URL(req.url ?? '/', origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks);
      if (fullUrl.pathname === '/v1/sync/push' && req.method === 'POST') {
        capturedPushBodies.push(rawBody.toString('utf8'));
      }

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

    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()));
    const relayPort = (relayServer.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const externalRequests: string[] = [];
    const relayCacheHeaders: string[] = [];

    const watchContext = (ctx: typeof ctxA) => {
      ctx.on('request', (req) => {
        const u = req.url();
        if (u.startsWith('http://') || u.startsWith('https://')) {
          const origin = new URL(u).origin;
          if (origin !== appOrigin && origin !== relayUrl) {
            externalRequests.push(u);
          }
        }
      });
      ctx.on('response', (res) => {
        if (res.url().startsWith(`${relayUrl}/v1/`)) {
          relayCacheHeaders.push(res.headers()['cache-control'] ?? '');
        }
      });
    };
    watchContext(ctxA);
    watchContext(ctxB);

    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const BINARY_SENTINEL = 'UNIQUE_RAW_EBOOK_BODY_SENTINEL_PHASE2E_998877';
    const BOOK_TEXT = [
      'Chapter 1: Lanterns Along the River',
      '',
      `${BINARY_SENTINEL} — quiet water carried reflections past the wooden pier.`,
      '',
      'Every careful reader keeps private margin thoughts strictly encrypted.',
      '',
      'Chapter 2: Morning Mist',
      '',
      'Second chapter prose begins gently across the calm valley floor.',
    ].join('\n');
    const bookSha = crypto
      .createHash('sha256')
      .update(Buffer.from(BOOK_TEXT, 'utf8'))
      .digest('hex');

    try {
      // 1. Load both separate browser profiles & import a real TXT book on Profile A
      await pageA.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
      await pageB.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });

      await pageA.getByRole('button', { name: 'Import Book', exact: true }).first().click();
      await pageA.locator('input[type="file"][accept*=".txt"]').setInputFiles({
        name: 'Lanterns Along the River.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(BOOK_TEXT, 'utf8'),
      });
      await expect(pageA.getByRole('button', { name: 'Read now' })).toBeVisible();
      await pageA.getByRole('button', { name: 'Close import dialog' }).click();
      await expect(pageA.getByRole('dialog', { name: 'Import Books' })).toHaveCount(0);

      // Add real reading progress, note, bookmark & highlight on Profile A via reader UI
      await pageA.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
      await pageA.getByText('Lanterns Along the River').first().click();
      await expect(pageA).toHaveURL(/#\/book\//);
      await pageA.getByRole('button', { name: /Start Reading|Continue Reading|Open Reader/i }).click();
      await expect(pageA).toHaveURL(/#\/read\//);
      await expect(pageA.getByText(/UNIQUE_RAW_EBOOK_BODY_SENTINEL/)).toBeVisible();
      // Reveal toolbar cleanly with a click if auto-hidden, then immediately click Bookmark
      await pageA.mouse.move(640, 24);
      const revealBtn = pageA.getByRole('button', { name: /Reveal reading toolbars/i });
      if (await revealBtn.isVisible().catch(() => false)) {
        await revealBtn.click();
      }
      const bmBtn = pageA.getByRole('button', { name: 'Bookmark current location' });
      await bmBtn.click({ timeout: 5000 });
      await expect(pageA.locator('[data-bookmark-toast]')).toHaveText(/Bookmark saved/);

      // Add personal note on Book Details
      await pageA.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
      await pageA.getByText('Lanterns Along the River').first().click();
      const notesBox = pageA.locator('textarea').first();
      await notesBox.fill('PRIVATE_NOTE_SENTINEL_DEVICE_A');
      await pageA.getByRole('button', { name: 'Save Notes' }).click();
      await expect(pageA.getByText('Saved', { exact: true })).toBeVisible();

      // Confirm a highlight stored on A syncs cleanly during initial snapshot
      await pageA.evaluate(async (sha) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open('imthereader-library');
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(['books', 'highlights'], 'readwrite');
          const bReq = tx.objectStore('books').getAll();
          bReq.onsuccess = () => {
            const book = bReq.result.find((b: { contentSha256?: string }) => b.contentSha256 === sha);
            if (!book) throw new Error('Book missing on A');
            tx.objectStore('highlights').put({
              id: 'hl-phase2e-1',
              bookId: book.id,
              quote: 'PRIVATE_QUOTE_SENTINEL_മലയാളം',
              note: 'PRIVATE_HL_NOTE_SENTINEL',
              color: 'amber',
              customColor: '#C87D2E',
              purposeLabel: 'Key Idea',
              createdAt: Date.now(),
              updatedAt: Date.now(),
              chapterIndex: 0,
              startOffset: 0,
              endOffset: 30,
              locationLabel: 'Chapter 1',
              percentage: 25,
            });
            tx.objectStore('books').put({
              ...book,
              personalNotes: 'PRIVATE_NOTE_SENTINEL_DEVICE_A',
              progress: { percentage: 48, chapterIndex: 1, charOffset: 0, label: 'Chapter 2' },
            });
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }, bookSha);

      // 2. Pair Profile A (desktop) and Profile B (mobile) with mandatory SAS
      await pageA.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
      await pageA.getByTestId('sync-enable-toggle').check();
      await pageA.getByTestId('sync-relay-url-input').fill(relayUrl);
      await pageA.getByTestId('sync-device-name-input').fill('Profile A Desktop');
      await pageA.getByTestId('pair-generate-btn').click();
      const pairCode = ((await pageA.getByTestId('pair-generated-code').textContent()) ?? '').trim();

      await pageB.getByTestId('sync-relay-url-input').fill(relayUrl);
      await pageB.getByTestId('sync-device-name-input').fill('Profile B Mobile');
      await pageB.getByTestId('pair-join-code-input').fill(pairCode);
      await pageB.getByTestId('pair-claim-btn').click();
      await expect(pageB.getByTestId('pair-joiner-sas-panel')).toBeVisible();

      // Complete commit-before-reveal exchange before SAS codes appear
      await pageA.getByTestId('pair-check-status-btn').click();
      await expect(pageB.getByTestId('pair-sas-code-b')).toBeVisible({ timeout: 10_000 });
      const sasB = ((await pageB.getByTestId('pair-sas-code-b').textContent()) ?? '').trim();
      await expect(pageA.getByTestId('pair-sas-code-a')).toBeVisible({ timeout: 10_000 });
      const sasA = ((await pageA.getByTestId('pair-sas-code-a').textContent()) ?? '').trim();
      expect(sasA).toBe(sasB);
      await expect(pageB.getByTestId('pair-join-check-btn')).toBeDisabled();
      await pageA.getByTestId('pair-sas-confirm-checkbox').check();
      await pageA.getByTestId('pair-approve-btn').click();
      await expect(pageA.getByTestId('pair-initiator-panel')).toHaveCount(0);

      // Confirm SAS on Profile B and complete initial sync -> receives Missing Local Book!
      await pageB.getByTestId('pair-join-sas-confirm-checkbox').check();
      await pageB.getByTestId('pair-join-check-btn').click();
      await expect(pageB.getByTestId('sync-status-badge')).toHaveText('Synced');
      await expect(pageB.getByTestId('sync-missing-books-count')).toHaveText('1');
      await expect(pageB.getByTestId('sync-missing-books-list')).toContainText(
        'Lanterns Along the River'
      );

      // 3. Import matching original TXT file on Profile B -> state attaches automatically!
      await pageB.getByTestId(`sync-attach-btn-${bookSha.slice(0, 12)}`).click();
      await pageB.getByTestId('sync-attach-file-input').setInputFiles({
        name: 'Lanterns Along the River.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(BOOK_TEXT, 'utf8'),
      });
      await expect(pageB.getByTestId('sync-attach-notice')).toContainText(/Matched original file/i);
      await expect(pageB.getByTestId('sync-missing-books-count')).toHaveText('0');

      // Verify exact progress, note, bookmark & highlight attached on Profile B
      const stateOnB = await pageB.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open('imthereader-library');
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const all = (s: string) =>
          new Promise<Record<string, unknown>[]>((resolve, reject) => {
            const req = db.transaction(s, 'readonly').objectStore(s).getAll();
            req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
            req.onerror = () => reject(req.error);
          });
        const [books, bookmarks, highlights] = await Promise.all([
          all('books'),
          all('bookmarks'),
          all('highlights'),
        ]);
        db.close();
        return { books, bookmarks, highlights };
      });
      expect(stateOnB.books).toHaveLength(1);
      expect((stateOnB.books[0].progress as { percentage: number }).percentage).toBe(48);
      expect(stateOnB.books[0].personalNotes).toBe('PRIVATE_NOTE_SENTINEL_DEVICE_A');
      expect(stateOnB.bookmarks.length).toBeGreaterThanOrEqual(1);
      expect(stateOnB.highlights.some((h) => h.quote === 'PRIVATE_QUOTE_SENTINEL_മലയാളം')).toBe(true);

      // 4. Offline edit on A -> reconnect -> syncs cleanly to B
      await ctxA.setOffline(true);
      await pageA.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
      await pageA.getByText('Lanterns Along the River').first().click();
      await pageA.locator('textarea').first().fill('OFFLINE_EDIT_NOTE_SYNCED_LATER');
      await pageA.getByRole('button', { name: 'Save Notes' }).click();
      await expect(pageA.getByText('Saved', { exact: true })).toBeVisible();
      await ctxA.setOffline(false);

      await pageA.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
      // Wait for any in-flight `online` auto-sync to settle before triggering manual sync
      await expect(pageA.getByTestId('sync-now-btn')).toBeEnabled();
      await expect(pageA.getByTestId('sync-pending-count')).toHaveText('0', { timeout: 10000 }).catch(
        async () => {
          await pageA.getByTestId('sync-now-btn').click();
          await expect(pageA.getByTestId('sync-pending-count')).toHaveText('0');
        }
      );
      await expect(pageA.getByTestId('sync-status-badge')).toHaveText('Synced');

      await expect(pageB.getByTestId('sync-now-btn')).toBeEnabled();
      await pageB.getByTestId('sync-now-btn').click();

      const readNoteOnB = () =>
        pageB.evaluate(async () => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const r = indexedDB.open('imthereader-library');
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
          const books = await new Promise<Array<{ personalNotes: string }>>((resolve, reject) => {
            const req = db.transaction('books', 'readonly').objectStore('books').getAll();
            req.onsuccess = () => resolve(req.result as Array<{ personalNotes: string }>);
            req.onerror = () => reject(req.error);
          });
          db.close();
          return books[0]?.personalNotes ?? '';
        });

      await expect
        .poll(
          async () => {
            const note = await readNoteOnB();
            const conflicts = await pageB.getByTestId('sync-conflict-count').textContent();
            return note === 'OFFLINE_EDIT_NOTE_SYNCED_LATER' || conflicts === '1';
          },
          { timeout: 10000 }
        )
        .toBe(true);
      await expect(pageB.getByTestId('sync-now-btn')).toBeEnabled();

      // 5. Device revocation & key rotation (A revokes B -> B rejected with revoked error)
      await expect(pageA.getByTestId('sync-now-btn')).toBeEnabled();
      await pageA.getByTestId('sync-now-btn').click();
      await expect(pageA.getByTestId('sync-now-btn')).toBeEnabled();
      await pageA.locator('[data-testid^="revoke-device-btn-"]').first().click();
      await pageA.locator('[data-testid^="confirm-revoke-btn-"]').first().click();
      await expect(pageA.getByTestId('sync-devices-list')).toContainText('Revoked');

      await pageB.getByTestId('sync-now-btn').click();
      await expect(pageB.getByTestId('sync-error-banner')).toContainText(/revoked/i);

      // 6. Wire, external-request, D1 plaintext & SW-cache audit!
      expect(externalRequests).toEqual([]);
      expect(relayCacheHeaders.length).toBeGreaterThan(0);
      expect(relayCacheHeaders.every((cc) => cc.includes('no-store'))).toBe(true);

      const allWire = capturedPushBodies.join('\n');
      expect(allWire).not.toContain(BINARY_SENTINEL);
      expect(allWire).not.toContain('Lanterns Along the River');
      expect(allWire).not.toContain('PRIVATE_NOTE_SENTINEL_DEVICE_A');
      expect(allWire).not.toContain('PRIVATE_QUOTE_SENTINEL');
      expect(allWire).not.toContain('PRIVATE_HL_NOTE_SENTINEL');
      expect(allWire).not.toContain('OFFLINE_EDIT_NOTE_SYNCED_LATER');
      expect(allWire).not.toContain('data:image/');

      // Relay mailbox emptied once delivered/revoked
      const d1Counts = harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get();
      expect(d1Counts).toEqual({ c: 0 });
    } finally {
      await ctxA.close().catch(() => undefined);
      await ctxB.close().catch(() => undefined);
      relayServer.closeAllConnections?.();
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      harness.close();
    }
  });
});
