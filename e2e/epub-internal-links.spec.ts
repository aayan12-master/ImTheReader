import { test, expect, type Page } from 'playwright/test';
import JSZip from 'jszip';

type BinaryPayload = Exclude<
  Parameters<Page['setInputFiles']>[1],
  string | ReadonlyArray<string> | ReadonlyArray<unknown>
>;

interface NodeBufferLike {
  from(data: Uint8Array | string, encoding?: string): BinaryPayload['buffer'];
}

function getNodeBuffer(): NodeBufferLike {
  return (globalThis as unknown as { Buffer: NodeBufferLike }).Buffer;
}

/**
 * Builds an EPUB 3 book with:
 * - Ch 1 (OEBPS/Text/ch1.xhtml): mid-chapter passage with:
 *   - same-document footnote link (#fn-1) pointing to the end of Ch 1
 *   - cross-chapter reference link (ch2.xhtml#page-286)
 *   - external https:// link & mailto: link
 * - Ch 2 (OEBPS/Text/ch2.xhtml): target #page-286 containing a nested link to ../Notes/endnotes.xhtml#endnote-7
 * - Endnotes (OEBPS/Notes/endnotes.xhtml): target #endnote-7
 */
async function buildLinkedEpub(title = 'Linked Reference Book'): Promise<BinaryPayload['buffer']> {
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

  const filler = (prefix: string, count: number) =>
    Array.from(
      { length: count },
      (_, i) =>
        `<p>${prefix} filler paragraph ${i + 1}: quiet rain tapped steadily along the brass sill while calm pages waited to be turned across the study.</p>`
    ).join('\n');

  zip.file(
    'OEBPS/Text/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title></head>
  <body>
    <h1>Chapter 1: Departure</h1>
    ${filler('Ch1 early', 14)}
    <p id="source-para">Ch1 Source Passage: see the detailed note on <a id="ref-p286" href="ch2.xhtml#page-286">page 286</a>, consult <a id="ref-fn1" href="#fn-1">footnote 1</a>, visit <a id="ref-ext" href="https://example.com/archive">external archive</a>, or write <a id="ref-mail" href="mailto:reader@example.com">author mail</a>.</p>
    ${filler('Ch1 middle', 18)}
    <aside id="fn-1"><p>Footnote 1 Destination: the original manuscript dated this letter to November 1894.</p></aside>
  </body>
</html>`
  );

  zip.file(
    'OEBPS/Text/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 2</title></head>
  <body>
    <h1>Chapter 2: Harbor Ledger</h1>
    ${filler('Ch2 intro', 16)}
    <p id="page-286">Page 286 Destination: ledger entries confirmed the night tide; further proof lies in <a id="ref-endnote" href="../Notes/endnotes.xhtml#endnote-7">endnote 7</a>.</p>
    ${filler('Ch2 tail', 10)}
  </body>
</html>`
  );

  zip.file(
    'OEBPS/Notes/endnotes.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Endnotes</title></head>
  <body>
    <h1>Endnotes</h1>
    ${filler('Note intro', 10)}
    <p id="endnote-7">Endnote 7 Destination: archival witness signed the harbor log at dawn.</p>
    ${filler('Note tail', 6)}
  </body>
</html>`
  );

  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="Text/ch1.xhtml">Chapter 1</a></li>
        <li><a href="Text/ch2.xhtml">Chapter 2</a></li>
        <li><a href="Notes/endnotes.xhtml">Endnotes</a></li>
      </ol>
    </nav>
  </body>
</html>`
  );

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">imthereader-links-${encodeURIComponent(title)}</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:creator>Link Test Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="notes" href="Notes/endnotes.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="notes"/>
  </spine>
</package>`
  );

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return getNodeBuffer().from(uint8);
}

async function importAndOpenBook(page: Page, name: string, buffer: BinaryPayload['buffer']) {
  await page.goto('/#/library');
  const importBtn = page.getByRole('button', { name: /Import/i }).first();
  await expect(importBtn).toBeVisible();
  await importBtn.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles({
    name,
    mimeType: 'application/epub+zip',
    buffer,
  });
  const readNow = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNow).toBeVisible({ timeout: 20_000 });
  await readNow.click();
  await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.frameLocator('iframe').first().locator('body p').first()).toBeVisible({
    timeout: 15_000,
  });
}

async function readDbSnapshot(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const q = indexedDB.open('imthereader-library', 1);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    const readStore = <T,>(name: string) =>
      new Promise<T[]>((resolve) => {
        const tx = db.transaction(name, 'readonly');
        const g = tx.objectStore(name).getAll();
        tx.oncomplete = () => resolve(g.result as T[]);
      });
    const books = await readStore<{ id: string; title: string; progress: { cfi?: string; percentage: number } }>('books');
    const bookmarks = await readStore<{ id: string }>('bookmarks');
    const highlights = await readStore<{ id: string }>('highlights');
    return { books, bookmarksCount: bookmarks.length, highlightsCount: highlights.length };
  });
}

async function isInActiveColumn(page: Page, id: string): Promise<boolean> {
  return page.evaluate((targetId) => {
    const iframe = document.querySelector('iframe');
    const scroller = document.querySelector('.epub-container');
    if (!iframe || !scroller || !iframe.contentDocument) return false;
    const el = iframe.contentDocument.getElementById(targetId);
    if (!el) return false;
    const er = el.getBoundingClientRect();
    const ir = iframe.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    const absLeft = ir.left + er.left;
    const absRight = ir.left + er.right;
    return absRight > sr.left + 4 && absLeft < sr.right - 4;
  }, id);
}

async function advanceToVisibleId(page: Page, id: string) {
  for (let i = 0; i < 8; i++) {
    if (await isInActiveColumn(page, id)) return;
    if (!(await page.getByRole('button', { name: 'Next page' }).first().isVisible())) {
      await page.keyboard.press('t');
    }
    await page.getByRole('button', { name: 'Next page' }).first().click();
    await page.waitForTimeout(250);
  }
  throw new Error(`Element #${id} never entered active viewport column`);
}

test.describe('EPUB Internal Link Navigation & Return History', () => {
  test('supports nested cross-chapter & fragment links, exact CFI return, browser Back, external link safety, progress preservation, and book isolation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await importAndOpenBook(page, 'linked-primary.epub', await buildLinkedEpub('Linked Reference Book'));
    const frame = page.frameLocator('iframe').first();

    // Advance from Chapter 1 opening until #source-para is actually in the active column
    await advanceToVisibleId(page, 'source-para');
    await expect(frame.locator('#source-para')).toBeVisible();
    // Wait for the 220ms debounced reading-progress flush to settle on the #source-para column
    await page.waitForTimeout(400);
    await expect
      .poll(async () => (await readDbSnapshot(page)).books[0]?.progress?.cfi, {
        timeout: 5000,
      })
      .not.toBe('epubcfi(/6/2!/4/2/1:0)');

    // Tag live iframe to confirm navigation never reloads/remounts the book engine
    await page.evaluate(() => {
      document.querySelector('iframe')?.setAttribute('data-nav-instance', 'alive');
    });

    // Record exact pre-navigation CFI and existing annotations count
    const before = await readDbSnapshot(page);
    const sourceCfi = before.books[0]?.progress?.cfi;
    expect(sourceCfi).toBeTruthy();

    // No Return button before any internal link click
    const returnBtn = page.getByRole('button', { name: 'Return to previous reading position' });
    await expect(returnBtn).toHaveCount(0);

    // 1. Clicking external https:// or mailto: links must NOT create an internal history entry
    await page.evaluate(() => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      const ext = doc.getElementById('ref-ext') as HTMLAnchorElement;
      const mail = doc.getElementById('ref-mail') as HTMLAnchorElement;
      // Prevent opening an actual external OS tab/mail app in CI while letting capture phase run
      ext.addEventListener('click', (e) => e.preventDefault(), { once: true });
      mail.addEventListener('click', (e) => e.preventDefault(), { once: true });
      ext.click();
      mail.click();
    });
    await expect(returnBtn).toHaveCount(0);

    // 2. Click same-document footnote link (#fn-1) and return via Back arrow
    await frame.locator('#ref-fn1').click();
    await expect.poll(() => isInActiveColumn(page, 'fn-1'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toBeVisible();
    await expect(returnBtn).toHaveAttribute('data-history-depth', '1');
    await page.waitForTimeout(350);

    // Saved progress in IndexedDB must remain pinned to sourceCfi during temporary footnote visit
    const duringFn = await readDbSnapshot(page);
    expect(duringFn.books[0]?.progress?.cfi).toBe(sourceCfi);
    expect(duringFn.bookmarksCount).toBe(0);
    expect(duringFn.highlightsCount).toBe(0);

    await returnBtn.click();
    await expect.poll(() => isInActiveColumn(page, 'source-para'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toHaveCount(0);
    await page.waitForTimeout(350);
    expect((await readDbSnapshot(page)).books[0]?.progress?.cfi).toBe(sourceCfi);
    expect(
      await page.evaluate(() => document.querySelector('iframe')?.getAttribute('data-nav-instance'))
    ).toBe('alive');

    // 3. Nested cross-chapter links: A (#source-para) -> B (ch2.xhtml#page-286) -> C (../Notes/endnotes.xhtml#endnote-7)
    await frame.locator('#ref-p286').click();
    await expect.poll(() => isInActiveColumn(page, 'page-286'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toHaveAttribute('data-history-depth', '1');
    await page.waitForTimeout(350);

    // Progress must STILL remain sourceCfi while exploring Chapter 2 / page 286
    expect((await readDbSnapshot(page)).books[0]?.progress?.cfi).toBe(sourceCfi);

    await frame.locator('#ref-endnote').click();
    await expect.poll(() => isInActiveColumn(page, 'endnote-7'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toHaveAttribute('data-history-depth', '2');
    await page.waitForTimeout(350);

    // Press Back once (C -> B) using the reader Back arrow
    await returnBtn.click();
    await expect.poll(() => isInActiveColumn(page, 'page-286'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toHaveAttribute('data-history-depth', '1');

    // Press Back again (B -> A) using browser Back (goBack)
    await page.goBack();
    await expect.poll(() => isInActiveColumn(page, 'source-para'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toHaveCount(0);
    await page.waitForTimeout(400);

    // Confirm exact CFI restored, no bookmarks/highlights created, and zero unexpected remounts
    const afterNested = await readDbSnapshot(page);
    expect(afterNested.books[0]?.progress?.cfi).toBe(sourceCfi);
    expect(afterNested.bookmarksCount).toBe(0);
    expect(afterNested.highlightsCount).toBe(0);

    // 4. Refresh after returning -> persisted normal progress restores the source passage
    await page.reload();
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => isInActiveColumn(page, 'source-para'), { timeout: 15_000 }).toBe(true);
    await expect(returnBtn).toHaveCount(0);

    // 5. Navigate into a reference, then switch to a second book -> history must NOT leak
    await page.frameLocator('iframe').first().locator('#ref-p286').click();
    await expect.poll(() => isInActiveColumn(page, 'page-286'), { timeout: 10_000 }).toBe(true);
    await expect(returnBtn).toBeVisible();

    await importAndOpenBook(page, 'linked-secondary.epub', await buildLinkedEpub('Second Isolated Book'));
    await expect(returnBtn).toHaveCount(0);
  });

  test('handles rapid nested link clicks safely without stale async overwrites', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await importAndOpenBook(page, 'rapid-links.epub', await buildLinkedEpub('Rapid Link Book'));
    const frame = page.frameLocator('iframe').first();

    await advanceToVisibleId(page, 'source-para');
    await expect(frame.locator('#source-para')).toBeVisible();
    await page.waitForTimeout(400);
    await expect
      .poll(async () => (await readDbSnapshot(page)).books[0]?.progress?.cfi, {
        timeout: 5000,
      })
      .not.toBe('epubcfi(/6/2!/4/2/1:0)');
    const sourceCfi = (await readDbSnapshot(page)).books[0]?.progress?.cfi;
    expect(sourceCfi).toBeTruthy();

    // Fire footnote click immediately followed by cross-chapter page-286 click
    await page.evaluate(() => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      (doc.getElementById('ref-fn1') as HTMLElement).click();
      (doc.getElementById('ref-p286') as HTMLElement).click();
    });

    await expect.poll(() => isInActiveColumn(page, 'page-286'), { timeout: 10_000 }).toBe(true);
    const returnBtn = page.getByRole('button', { name: 'Return to previous reading position' });
    await expect(returnBtn).toBeVisible();

    // Drain history stack back to original source passage
    while ((await returnBtn.count()) > 0) {
      await returnBtn.click();
      await page.waitForTimeout(250);
    }
    await expect.poll(() => isInActiveColumn(page, 'source-para'), { timeout: 10_000 }).toBe(true);
    await page.waitForTimeout(350);
    expect((await readDbSnapshot(page)).books[0]?.progress?.cfi).toBe(sourceCfi);
  });
});
