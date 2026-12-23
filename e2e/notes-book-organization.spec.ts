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

async function buildSampleEpub(): Promise<BinaryPayload['buffer']> {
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

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title></head>
  <body>
    <h1>Chapter 1: Harbor Dawn</h1>
    <p id="epub-target-1">EPUB Alpha Highlight: lanterns along the stone breakwater glowed before sunrise.</p>
    <p id="epub-ml">മലയാളം വായനാ വാചകം: പുസ്തകത്താളുകളിലെ ഓർമ്മകൾ കൃത്യമായി രേഖപ്പെടുത്തുന്നു.</p>
  </body>
</html>`
  );

  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter 1: Harbor Dawn</a></li></ol></nav>
  </body>
</html>`
  );

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">notes-org-alpha-epub</dc:identifier>
    <dc:title>Alpha Harbor Folio</dc:title>
    <dc:creator>Elena Vance</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`
  );

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return getNodeBuffer().from(uint8);
}

function buildBetaTxt(): BinaryPayload['buffer'] {
  return getNodeBuffer().from(
    `# Beta Reflections\n\nChapter 1: Autumn Study\n\nTXT Beta Highlight: cedar smoke drifted across the quiet garden path.\n`,
    'utf8'
  );
}

function buildEmptyTxt(): BinaryPayload['buffer'] {
  return getNodeBuffer().from(
    `# Empty Volume\n\nChapter 1: Blank\n\nThis third book intentionally has no notes or highlights yet.\n`,
    'utf8'
  );
}

async function importAndOpenBook(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] },
  waitSelector: string
) {
  await page.goto('/#/library');
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readNow = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNow).toBeVisible({ timeout: 20_000 });
  await readNow.click();
  await expect(page.locator(waitSelector).first()).toBeVisible({ timeout: 15_000 });
}

test.describe('Step 3 — Book-Specific Notes & Highlights Organization', () => {
  test('defaults to recently opened book, organizes All/Notes/Highlights per book, keeps search/filter scoped, and navigates safely including unavailable files', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    // Empty library state
    await page.goto('/#/notes');
    await expect(page.getByTestId('notes-empty-library')).toBeVisible();

    // 1. Import Alpha EPUB & create highlight + margin note
    await importAndOpenBook(
      page,
      { name: 'alpha.epub', mimeType: 'application/epub+zip', buffer: await buildSampleEpub() },
      'iframe'
    );
    await expect(page.frameLocator('iframe').first().locator('#epub-target-1')).toBeVisible();
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = doc.getElementById('epub-target-1')!;
      const r = doc.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 42);
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    const popover = page.locator('[data-highlight-popover="true"]');
    await expect(popover).toBeVisible();
    await popover.getByRole('button', { name: 'Add note' }).click();
    await popover.getByRole('textbox').fill('Alpha margin reflection');
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();

    // 2. Import Empty Volume without annotating (stays unannotated in background)
    await page.goto('/#/library');
    await page.getByRole('button', { name: /Import/i }).first().click();
    const dlg = page.getByRole('dialog');
    await dlg.locator('input[type="file"]').setInputFiles({
      name: 'empty.txt',
      mimeType: 'text/plain',
      buffer: buildEmptyTxt(),
    });
    await expect(dlg.getByRole('button', { name: 'Read now' }).first()).toBeVisible({ timeout: 15_000 });
    await dlg.getByRole('button', { name: 'Close import dialog' }).click();

    // 3. Import & read Beta TXT, create a highlight AND a Book Reflection -> becomes most recently opened book!
    await importAndOpenBook(
      page,
      { name: 'beta.txt', mimeType: 'text/plain', buffer: buildBetaTxt() },
      'p[data-para-index]'
    );
    await page.evaluate(() => {
      const p = document.querySelector('p[data-para-index]')!;
      const r = document.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 35);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible();
    await popover.getByRole('button', { name: 'Highlight Personal Note' }).click();
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();

    // Save personal Book Reflection on Beta
    await page.getByRole('button', { name: 'Notes and highlights' }).click();
    const panel = page.locator('[data-reader-panel]');
    await panel.getByRole('textbox', { name: 'Book reflections' }).fill('Beta overarching personal reflection.');
    await panel.getByRole('button', { name: 'Save Note' }).click();
    await expect(panel.getByText('Saved', { exact: true })).toBeVisible();

    // 4. Open Notes & Highlights: MUST default to Beta (most recently opened), NOT All Books or Alpha!
    await page.goto('/#/notes');
    await expect(page.getByTestId('selected-book-title')).toHaveText(/Beta Reflections/i);
    await expect(page.getByText(/TXT Beta Highlight/i)).toBeVisible();
    await expect(page.getByText(/Beta overarching personal reflection/i)).toBeVisible();
    await expect(page.getByText(/EPUB Alpha Highlight/i)).toHaveCount(0);

    // Tabs check: All vs Notes vs Highlights
    const tabs = page.getByRole('group', { name: 'Annotation categories' });
    await tabs.getByRole('button', { name: /Notes/i }).click();
    await expect(page.getByText(/Beta overarching personal reflection/i)).toBeVisible();
    await expect(page.getByText(/TXT Beta Highlight/i)).toHaveCount(0);

    await tabs.getByRole('button', { name: /Highlights/i }).click();
    await expect(page.getByText(/TXT Beta Highlight/i)).toBeVisible();
    await expect(page.getByText(/Beta overarching personal reflection/i)).toHaveCount(0);

    await tabs.getByRole('button', { name: /All/i }).click();

    // 5. Switch to Alpha EPUB via Book Selector -> shows ONLY Alpha highlight + note
    await page.getByRole('group', { name: 'Switch book' }).getByRole('button', { name: /Alpha Harbor Folio/i }).click();
    await expect(page.getByTestId('selected-book-title')).toHaveText(/Alpha Harbor Folio/i);
    await expect(page.getByText(/EPUB Alpha Highlight/i)).toBeVisible();
    await expect(page.getByText(/Alpha margin reflection/i)).toBeVisible();
    await expect(page.getByText(/TXT Beta Highlight/i)).toHaveCount(0);

    // Switch to Empty Volume -> shows helpful per-book empty state
    await page.getByRole('group', { name: 'Switch book' }).getByRole('button', { name: /Empty Volume/i }).click();
    await expect(page.getByTestId('notes-empty-book')).toBeVisible();
    await expect(page.getByTestId('notes-empty-book')).toContainText(/Empty Volume/i);

    // Explicit secondary All Books option combines both books & shows book names on cards
    await page.getByRole('group', { name: 'Switch book' }).getByRole('button', { name: 'All Books' }).click();
    await expect(page.getByTestId('selected-book-title')).toContainText('All Books');
    await expect(page.getByText(/EPUB Alpha Highlight/i)).toBeVisible();
    await expect(page.getByText(/TXT Beta Highlight/i)).toBeVisible();

    // Scoped search on Alpha
    await page.getByRole('group', { name: 'Switch book' }).getByRole('button', { name: /Alpha Harbor Folio/i }).click();
    await page.getByRole('searchbox', { name: 'Search saved notes and highlights' }).fill('garden');
    await expect(page.getByTestId('notes-empty-book')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();

    // 6. Click saved highlight on Alpha -> opens Alpha EPUB, scrolls & pulses highlight WITHOUT creating a duplicate!
    await page.getByRole('button', { name: 'Open passage in book' }).first().click();
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-imthereader-nav-pulse="true"]')).toBeVisible({ timeout: 10_000 });

    const hlCount = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const q = indexedDB.open('imthereader-library', 1);
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
      return new Promise<number>((resolve) => {
        const tx = db.transaction('highlights', 'readonly');
        const req = tx.objectStore('highlights').getAll();
        tx.oncomplete = () => resolve(req.result.length);
      });
    });
    expect(hlCount).toBe(2);

    // 7. Unavailable book file handling -> deletes Alpha file binary cleanly and verifies inline notice on Notes page
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const q = indexedDB.open('imthereader-library', 1);
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
      const books = await new Promise<Array<{ id: string; title: string }>>((resolve) => {
        const tx = db.transaction('books', 'readonly');
        const g = tx.objectStore('books').getAll();
        tx.oncomplete = () => resolve(g.result);
      });
      const alpha = books.find((b) => b.title.includes('Alpha Harbor'))!;
      await new Promise<void>((resolve) => {
        const tx = db.transaction('bookFiles', 'readwrite');
        tx.objectStore('bookFiles').delete(alpha.id);
        tx.oncomplete = () => resolve();
      });
    });

    await page.goto('/#/notes');
    await page.getByRole('group', { name: 'Switch book' }).getByRole('button', { name: /Alpha Harbor Folio/i }).click();
    await page.getByRole('button', { name: 'Open passage in book' }).first().click();
    await expect(page.getByTestId('notes-unavailable-notice')).toBeVisible();
    await expect(page.getByTestId('notes-unavailable-notice')).toContainText(/unavailable/i);

    // 8. Mobile 360px zero overflow check
    await page.setViewportSize({ width: 360, height: 740 });
    await expect(page.getByTestId('notes-book-selector')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflow).toBe(false);
  });
});
