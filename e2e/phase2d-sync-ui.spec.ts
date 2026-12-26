import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { test, expect, type Page } from 'playwright/test';
import { handleRelayRequest } from '../sync-server/src/index';
import type { Env } from '../sync-server/src/env';
import { createTestD1, type TestD1Harness } from '../sync-server/test/d1SqliteAdapter';

const SCREENSHOT_DIR = path.resolve(
  'C:/Users/aayan/.gemini/antigravity/brain/a0cb6865-e51c-48ac-8ac6-7baa252d2e2e/scratch/phase2d_screenshots'
);

interface LocalRelayServer {
  url: string;
  harness: TestD1Harness;
  setFailSync: (fail: boolean) => void;
  close: () => Promise<void>;
}

async function startLocalRelay(allowedOrigin: string): Promise<LocalRelayServer> {
  const harness = createTestD1();
  let failSync = false;

  const env: Env = {
    DB: harness.db,
    ENVIRONMENT: 'development',
    ALLOW_INSECURE_HTTP: 'true',
    ALLOWED_ORIGINS: allowedOrigin,
    RATE_LIMIT_SALT: 'e2e-test-salt-0123456789abcdef0123456789abcdef',
    PAIRING_LOOKUP_SECRET: 'e2e-test-lookup-secret-0123456789abcdef0123456789abcdef',
  };

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const fullUrl = new URL(req.url ?? '/', origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks);

      if (failSync && fullUrl.pathname.startsWith('/v1/sync/')) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': req.headers.origin ?? allowedOrigin,
          Vary: 'Origin',
        });
        res.end(
          JSON.stringify({
            error: 'service_unavailable',
            message: 'Simulated temporary relay outage.',
          })
        );
        return;
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }

      const webReq = new Request(fullUrl.toString(), {
        method: req.method ?? 'GET',
        headers,
        body:
          req.method === 'POST' && rawBody.byteLength > 0
            ? rawBody
            : undefined,
      });

      const webRes = await handleRelayRequest(webReq, env, Date.now());
      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(webRes.status, outHeaders);
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'test_relay_error',
          message: err instanceof Error ? err.message : 'Server error',
        })
      );
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    setFailSync: (fail) => {
      failSync = fail;
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      harness.close();
    },
  };
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

async function seedConflictAndPendingBook(
  page: Page,
  params: {
    conflictId: string;
    matchingSha: string;
    matchingTitle: string;
  }
): Promise<void> {
  await page.evaluate(async (p) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('imthereader-library');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['syncConflicts', 'syncPendingBooks'], 'readwrite');
      tx.objectStore('syncConflicts').put({
        conflictId: p.conflictId,
        entityKey: `book_notes:${p.matchingSha}`,
        entityType: 'book_notes',
        bookSha256: p.matchingSha,
        localText: 'Laptop reflection written on the train.',
        remoteText: 'Phone reflection captured late at night.',
        localHlc: '1766500001000-00000-dev-a',
        remoteHlc: '1766500002000-00000-dev-b',
        remoteDeviceId: 'dev-phone-b',
        remoteDeviceName: 'Phone B',
        detectedAt: Date.now() - 120_000,
        resolved: false,
      });

      tx.objectStore('syncPendingBooks').put({
        sha256: p.matchingSha,
        format: 'txt',
        title: p.matchingTitle,
        author: 'R. Narayan',
        description: 'Synced metadata awaiting original local file.',
        categories: ['Synced'],
        fileSize: 1200,
        status: 'currently_reading',
        isFavorite: true,
        personalNotes: 'Synced note waiting to attach.',
        addedAt: Date.now() - 60_000,
        progress: { percentage: 44, chapterIndex: 0, charOffset: 50, label: 'Chapter 1' },
        readingSeconds: 480,
        bookmarks: [
          {
            id: 'bm-pending-1',
            bookId: p.matchingSha,
            title: 'Key Passage',
            location: { percentage: 44, chapterIndex: 0, charOffset: 50 },
            createdAt: Date.now() - 50_000,
          },
        ],
        highlights: [
          {
            id: 'hl-pending-1',
            bookId: p.matchingSha,
            quote: 'A calm morning light crossed the desk.',
            note: 'Saved on another device',
            color: 'amber',
            createdAt: Date.now() - 40_000,
            updatedAt: Date.now() - 40_000,
            chapterIndex: 0,
            startOffset: 0,
            endOffset: 38,
            locationLabel: 'Chapter 1',
            percentage: 44,
          },
        ],
        sessions: [
          {
            id: 'ses-pending-1',
            bookId: p.matchingSha,
            dateKey: '2026-12-23',
            seconds: 480,
            startedAt: Date.now() - 480_000,
            endedAt: Date.now(),
          },
        ],
        updatedHlc: '1766500003000-00000-dev-b',
        awaitingLocalFile: true,
      });

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, params);
}

test.describe('Phase 2D — Sync & Devices UI', () => {
  test('supports pairing with mandatory SAS, sync status/toggle/retry, offline state, and device revocation', async ({
    browser,
    baseURL,
  }) => {
    const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:4173').origin;
    const relay = await startLocalRelay(appOrigin);

    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      await pageA.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
      await pageB.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });

      // Initially disabled & backup restore disclaimer visible
      await expect(pageA.getByTestId('sync-status-badge')).toHaveText('Disabled');
      await expect(
        pageA.getByText(
          'Backup restoration updates this device locally and does not automatically generate sync operations.'
        )
      ).toBeVisible();

      // Enable & disable toggle works cleanly
      await pageA.getByTestId('sync-enable-toggle').check();
      await expect(pageA.getByTestId('sync-status-badge')).toHaveText('Not connected');
      await pageA.getByTestId('sync-enable-toggle').uncheck();
      await expect(pageA.getByTestId('sync-status-badge')).toHaveText('Disabled');
      await pageA.getByTestId('sync-enable-toggle').check();

      // Initiate pairing on Device A
      await pageA.getByTestId('sync-relay-url-input').fill(relay.url);
      await pageA.getByTestId('sync-device-name-input').fill('Desktop Reader');
      await pageA.getByTestId('pair-generate-btn').click();
      await expect(pageA.getByTestId('pair-generated-code')).toBeVisible();
      const pairCode = (await pageA.getByTestId('pair-generated-code').textContent())?.trim() ?? '';
      expect(pairCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

      // Claim pairing on Device B (mobile viewport) -> locks commitB
      await pageB.getByTestId('sync-relay-url-input').fill(relay.url);
      await pageB.getByTestId('sync-device-name-input').fill('Pocket Phone');
      await pageB.getByTestId('pair-join-code-input').fill(pairCode);
      await pageB.getByTestId('pair-claim-btn').click();
      await expect(pageB.getByTestId('pair-joiner-sas-panel')).toBeVisible();

      // Initiator detects claim and reveals commitA opening; joiner reveals commitB opening & displays SAS
      await pageA.getByTestId('pair-check-status-btn').click();
      await expect(pageB.getByTestId('pair-sas-code-b')).toBeVisible({ timeout: 10_000 });
      const sasB = (await pageB.getByTestId('pair-sas-code-b').textContent())?.trim() ?? '';
      expect(sasB).toMatch(/^\d{6}$/);
      // Device B's Confirm & Join button MUST stay disabled until SAS checkbox is confirmed
      await expect(pageB.getByTestId('pair-join-check-btn')).toBeDisabled();

      // Initiator receives revealB and displays matching SAS; approve disabled until confirmed
      await expect(pageA.getByTestId('pair-sas-initiator')).toBeVisible({ timeout: 10_000 });
      const sasA = (await pageA.getByTestId('pair-sas-code-a').textContent())?.trim() ?? '';
      expect(sasA).toBe(sasB);
      await expect(pageA.getByTestId('pair-approve-btn')).toBeDisabled();

      // Confirm SAS checkbox on BOTH devices, approve on A, then complete join on B
      await pageA.getByTestId('pair-sas-confirm-checkbox').check();
      await expect(pageA.getByTestId('pair-approve-btn')).toBeEnabled();
      await pageA.getByTestId('pair-approve-btn').click();

      await pageB.getByTestId('pair-join-sas-confirm-checkbox').check();
      await expect(pageB.getByTestId('pair-join-check-btn')).toBeEnabled();

      // Complete joiner approval & sync on Device B
      await expect(pageA.getByTestId('pair-initiator-panel')).toHaveCount(0);
      await pageB.getByTestId('pair-join-check-btn').click();
      await expect(pageB.getByTestId('pair-joiner-sas-panel')).toHaveCount(0);
      await expect(pageB.getByTestId('sync-status-badge')).toHaveText('Synced');

      // Manual Sync Now on A picks up Device B's encrypted device_meta name
      await pageA.getByTestId('sync-now-btn').click();
      await expect(pageA.getByTestId('sync-devices-list')).toContainText('Pocket Phone');
      await expect(pageA.getByTestId('sync-last-synced')).not.toHaveText('Never');

      // Verify zero private key/ciphertext leakage in Settings UI text
      const sectionText = (await pageA.getByTestId('sync-devices-section').textContent()) ?? '';
      expect(sectionText).not.toContain('identitySignPrivateKey');
      expect(sectionText).not.toContain('"kty"');
      expect(sectionText).not.toContain('syncKey');

      // Offline & Error / Retry states
      await ctxA.setOffline(true);
      await pageA.getByTestId('sync-now-btn').click();
      await expect(pageA.getByTestId('sync-offline-banner')).toBeVisible();
      await ctxA.setOffline(false);
      // Let browser `online` auto-sync settle before simulating a 503 relay outage
      await expect(pageA.getByTestId('sync-offline-banner')).toHaveCount(0);
      await expect(pageA.getByTestId('sync-status-badge')).toHaveText('Synced');

      relay.setFailSync(true);
      await pageA.getByTestId('sync-now-btn').click();
      await expect(pageA.getByTestId('sync-error-banner')).toBeVisible();
      await expect(pageA.getByTestId('sync-retry-btn')).toBeVisible();
      relay.setFailSync(false);
      await pageA.getByTestId('sync-retry-btn').click();
      await expect(pageA.getByTestId('sync-error-banner')).toHaveCount(0);
      await expect(pageA.getByTestId('sync-status-badge')).toHaveText('Synced');

      // Revoke Device B with explicit confirmation dialog explaining downloaded-data limit
      const revokeBtn = pageA.locator('[data-testid^="revoke-device-btn-"]').first();
      await revokeBtn.click();
      const confirmDialog = pageA.locator('[data-testid^="revoke-confirm-dialog-"]').first();
      await expect(confirmDialog).toBeVisible();
      await expect(confirmDialog).toContainText(
        'Data already downloaded by that device cannot be remotely erased.'
      );
      await confirmDialog.locator('[data-testid^="confirm-revoke-btn-"]').click();
      await expect(pageA.getByTestId('sync-devices-list')).toContainText('Revoked');

      // Device B sees revocation error safely when attempting Sync Now
      await pageB.getByTestId('sync-now-btn').click();
      await expect(pageB.getByTestId('sync-error-banner')).toContainText(/revoked/i);
    } finally {
      await ctxA.close();
      await ctxB.close();
      await relay.close();
    }
  });

  test('renders conflict review, missing local books + SHA-256 attach, mobile responsiveness, all 6 themes, and screenshots', async ({
    page,
    baseURL,
  }) => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:4173').origin;

    const matchingTxt =
      'Chapter 1: Morning Study\n\nA calm morning light crossed the desk. Every page remained quiet and clear.\n\nWords gathered slowly into lasting notes.';
    const wrongTxt =
      'Chapter 1: Morning Study\n\nThis is a different edition with a completely different fingerprint.';
    const matchingSha = sha256Hex(matchingTxt);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
    await seedConflictAndPendingBook(page, {
      conflictId: 'conflict-e2e-1',
      matchingSha,
      matchingTitle: 'Morning Study',
    });

    // Check Library banner for missing local file
    await page.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByTestId('library-pending-books-banner')).toBeVisible();
    await expect(page.getByTestId('library-pending-books-banner')).toContainText('Morning Study');

    // Reload Settings — unresolved conflict and missing book persist until resolved
    await page.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('sync-conflict-count')).toHaveText('1');
    await expect(page.getByTestId('sync-missing-books-count')).toHaveText('1');
    await expect(page.getByTestId('sync-conflict-card-conflict-e2e-1')).toContainText(
      'Laptop reflection written on the train.'
    );
    await expect(page.getByTestId('sync-conflict-card-conflict-e2e-1')).toContainText(
      'Phone reflection captured late at night.'
    );

    // Screenshot: Desktop Cream with Sync, Conflicts & Missing Books
    await page.getByTestId('sync-devices-section').scrollIntoViewIfNeeded();
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, 'sync-desktop-cream.png'),
      fullPage: false,
    });

    // Resolve conflict manually
    await page.getByTestId('conflict-manual-merge-conflict-e2e-1').click();
    await page
      .getByTestId('conflict-merge-textarea-conflict-e2e-1')
      .fill('Merged train and night reflections.');
    await page.getByTestId('conflict-save-merge-btn-conflict-e2e-1').click();
    await expect(page.getByTestId('sync-conflict-count')).toHaveText('0');
    await expect(page.getByTestId('sync-conflicts-section')).toContainText(
      'No unresolved note conflicts.'
    );

    // Attempting to attach a non-matching file keeps missing book waiting
    const attachInput = page.getByTestId('sync-attach-file-input');
    await page.getByTestId(`sync-attach-btn-${matchingSha.slice(0, 12)}`).click();
    await attachInput.setInputFiles({
      name: 'Morning Study.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(wrongTxt, 'utf8'),
    });
    await expect(page.getByTestId('sync-attach-notice')).toContainText(/did not match/i);
    await expect(page.getByTestId('sync-missing-books-count')).toHaveText('1');

    // Attaching the exact original file attaches metadata + annotations and clears pending item
    await page.getByTestId(`sync-attach-btn-${matchingSha.slice(0, 12)}`).click();
    await attachInput.setInputFiles({
      name: 'Morning Study Original.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(matchingTxt, 'utf8'),
    });
    await expect(page.getByTestId('sync-attach-notice')).toContainText(
      /Matched original file/i
    );
    await expect(page.getByTestId('sync-missing-books-count')).toHaveText('0');

    // Verify all 6 reading themes + Ink Dark site appearance on Settings with zero overflow
    const themeNames = ['Paper', 'Sepia', 'Classic Light', 'Dark', 'Midnight', 'Sage'];
    for (const themeName of themeNames) {
      await page.getByRole('button', { name: new RegExp(`^Aa\\s+${themeName}`) }).click();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);
    }

    // Ink Dark screenshot
    await page.getByRole('button', { name: /Ink Dark/i }).click();
    await page.getByTestId('sync-devices-section').scrollIntoViewIfNeeded();
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, 'sync-desktop-dark.png'),
      fullPage: false,
    });

    // Switch back to Warm Cream and check mobile viewports for zero horizontal overflow
    await page.getByRole('button', { name: /Warm Cream/i }).click();
    for (const [width, height] of [
      [320, 568],
      [360, 640],
      [390, 844],
      [412, 915],
    ]) {
      await page.setViewportSize({ width, height });
      await page.getByTestId('sync-devices-section').scrollIntoViewIfNeeded();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);
      if (width === 390) {
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, 'sync-mobile-390.png'),
          fullPage: false,
        });
      }
    }
  });

  test('Phase 2E/2F: displays M10 re-pair banner safely, preserves local books, checks recovery, and supports whitespace-padded pairing code paste (F11)', async ({
    browser,
    baseURL,
  }) => {
    const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:4173').origin;
    const relay = await startLocalRelay(appOrigin);

    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      await pageB.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
      // F11: pasting a 12-char pairing code with extra whitespace around hyphens must NOT truncate at 16 chars
      const paddedCode = 'K7M2 - 9P4R - 3X8W';
      const joinInput = pageB.getByTestId('pair-join-code-input');
      await joinInput.fill(paddedCode);
      expect(await joinInput.inputValue()).toBe(paddedCode);

      // Pair A and B legitimately via UI so B has real IndexedDB CryptoKeys and relay group state
      await pageA.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
      await pageA.getByTestId('sync-relay-url-input').fill(relay.url);
      await pageB.getByTestId('sync-relay-url-input').fill(relay.url);

      // Import a local TXT book with a personal note on B that MUST survive re-pair/unlink
      await pageB.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
      await pageB.getByRole('button', { name: 'Import Book', exact: true }).first().click();
      await pageB.locator('input[type="file"][accept*=".txt"]').setInputFiles({
        name: 'Safe Recovery Book.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Chapter 1\nLocal text that must survive recovery.', 'utf8'),
      });
      await expect(pageB.getByRole('button', { name: 'Read now' })).toBeVisible();
      await pageB.getByRole('button', { name: 'Close import dialog' }).click();
      await pageB.goto(`${appOrigin}/#/settings`, { waitUntil: 'networkidle' });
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

      // F4 UI check: while already paired, joiner input is disabled with clear explanation
      await expect(pageB.getByTestId('pair-already-paired-note')).toBeVisible();
      await expect(pageB.getByTestId('pair-join-code-input')).toBeDisabled();

      // Advance group key epoch on relay to 2 (without delivering a rotation packet to B)
      // and mark B in `re_pair_required` in IndexedDB to test the M10 recovery UI flow end-to-end.
      relay.harness.raw.prepare('UPDATE groups SET current_key_epoch = 2').run();
      await pageB.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('imthereader-library');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('syncState', 'readwrite');
          const store = tx.objectStore('syncState');
          const getReq = store.get('local');
          getReq.onsuccess = () => {
            const cur = getReq.result;
            store.put({
              ...cur,
              repairRequired: true,
              repairReason: 'Re-pair required to resume sync',
              repairDetectedAt: Date.now(),
              lastKnownServerEpoch: 2,
              lastError: 'Re-pair required to resume sync',
            });
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      });

      await pageB.reload({ waitUntil: 'networkidle' });
      const banner = pageB.getByTestId('sync-repair-banner');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('Re-pair required to resume sync');
      await expect(banner).toContainText(/local books, notes, highlights, bookmarks, and reading progress remain completely safe/i);
      await expect(pageB.getByTestId('sync-status-badge')).toHaveAttribute(
        'data-sync-status',
        're_pair_required'
      );

      // Clicking "Check for Recovery" while still behind epoch MUST keep the banner visible
      let pullSeen = false;
      pageB.on('request', (req) => {
        if (req.url().includes('/v1/sync/pull')) pullSeen = true;
      });
      await pageB.getByTestId('sync-check-recovery-btn').click();
      await expect.poll(() => pullSeen, { timeout: 5_000 }).toBe(true);
      await expect(banner).toBeVisible();

      // Clicking "Unlink & Re-pair" opens confirmation; cancelling does NOT unlink or delete data
      await pageB.getByTestId('sync-repair-unlink-btn').click();
      const dialog = pageB.getByRole('alertdialog', { name: 'Confirm unlink device' });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(banner).toBeVisible();

      // Confirming unlink clears sync state while keeping the local TXT book completely intact
      await pageB.getByTestId('sync-repair-unlink-btn').click();
      await pageB.getByTestId('sync-confirm-unlink-btn').click();
      await expect(banner).toHaveCount(0);
      await pageB.goto(`${appOrigin}/#/library`, { waitUntil: 'networkidle' });
      await expect(pageB.getByText('Safe Recovery Book')).toBeVisible();
    } finally {
      await ctxA.close();
      await ctxB.close();
      await relay.close();
    }
  });
});
