import { test, expect, type Page } from 'playwright/test';
import JSZip from 'jszip';

type BinaryPayload = Exclude<
  Parameters<Page['setInputFiles']>[1],
  string | ReadonlyArray<string> | ReadonlyArray<unknown>
>;

interface NodeBufferLike {
  from(data: Uint8Array | string, encoding?: string): BinaryPayload['buffer'];
  byteLength(str: string, encoding?: string): number;
}

function getNodeBuffer(): NodeBufferLike {
  return (globalThis as unknown as { Buffer: NodeBufferLike }).Buffer;
}

async function buildSampleEpubBuffer(): Promise<BinaryPayload['buffer']> {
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

  const ch1Paras = Array.from({ length: 14 }, (_, i) =>
    `<p>EPUB Chapter One paragraph ${i + 1}: calm morning prose fills the opening pages before we move ahead to Chapter Two.</p>`
  ).join('\n');

  const ch2Paras = Array.from({ length: 14 }, (_, i) => {
    if (i === 5) {
      return `<p>EPUB Chapter Two Preceding Paragraph: quiet harbor footsteps echoed before sunrise.</p>`;
    }
    if (i === 6) {
      return `<p>EPUB Chapter Two Highlight Target: lantern light reflected off quiet harbor water before dawn arrived.</p>`;
    }
    if (i === 7) {
      return `<p>EPUB Chapter Two Following Paragraph: steady morning wind cleared the mist along the pier.</p>`;
    }
    return `<p>EPUB Chapter Two paragraph ${i + 1}: harbor reflections continue steadily across the restored chapter.</p>`;
  }).join('\n');

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter I: Morning Rain</title></head>
  <body>
    <h1>Chapter I: Morning Rain</h1>
    ${ch1Paras}
  </body>
</html>`
  );

  zip.file(
    'OEBPS/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter II: Quiet Harbor</title></head>
  <body>
    <h1>Chapter II: Quiet Harbor</h1>
    ${ch2Paras}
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
        <li><a href="ch1.xhtml">Chapter I: Morning Rain</a></li>
        <li><a href="ch2.xhtml">Chapter II: Quiet Harbor</a></li>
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
    <dc:identifier id="uid">imthereader-backup-e2e-epub</dc:identifier>
    <dc:title>Backup Harbor EPUB</dc:title>
    <dc:creator>Harbor Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`
  );

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return getNodeBuffer().from(uint8);
}

function buildSamplePdfBuffer(): BinaryPayload['buffer'] {
  const Buf = getNodeBuffer();
  const escapePdfStr = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const pagesText = [
    [
      'PDF Page One Opening Paragraph',
      'Opening page context before advancing forward.',
      'Opening page footer summary.',
    ],
    [
      'PDF Page Two Intermediate Paragraph',
      'Botanical ink dries evenly on cotton paper.',
      'Intermediate page closing remark.',
    ],
    [
      'PDF Page Three Preceding Paragraph',
      'PDF Page Three Highlight Anchor: archival bindings preserve margin notes across decades.',
      'PDF Page Three Concluding Paragraph.',
    ],
  ];

  const objects: string[] = [];
  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  const pageKids: string[] = [];
  const pageObjs: string[] = [];
  let nextObjId = 4;

  for (let i = 0; i < pagesText.length; i++) {
    const pageId = nextObjId++;
    const contentId = nextObjId++;
    pageKids.push(`${pageId} 0 R`);

    const lines = pagesText[i]
      .map((line, lineIdx) => {
        const y = 700 - lineIdx * 110;
        return `BT /F1 14 Tf 72 ${y} Td (${escapePdfStr(line)}) Tj ET`;
      })
      .join('\n');

    pageObjs.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
    pageObjs.push(
      `${contentId} 0 obj\n<< /Length ${Buf.byteLength(lines, 'utf8')} >>\nstream\n${lines}\nendstream\nendobj\n`
    );
  }

  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageKids.join(' ')}] /Count ${pagesText.length} >>\nendobj\n`
  );
  objects.push(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );
  objects.push(...pageObjs);

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buf.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefStart = Buf.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buf.from(pdf, 'utf8');
}

function buildSampleTxtBuffer(variant?: 'modified'): BinaryPayload['buffer'] {
  const ch1Paras = Array.from({ length: 14 }, (_, i) => {
    if (i === 5) {
      return variant === 'modified'
        ? 'TXT Chapter One Modified Edition: altered edition prose with different SHA-256 bytes.'
        : 'TXT Chapter One Anchor Passage: golden afternoon light fell across the oak reading desk.';
    }
    return `Chapter one filler paragraph ${i + 1}: calm typography maintains context while reading.`;
  }).join('\n\n');

  const ch2Paras = Array.from({ length: 18 }, (_, i) => {
    if (i === 12) {
      return `TXT Chapter Two Highlight Passage: cobalt ink dried along the wide margins of the traveler notebook.`;
    }
    return `Chapter two filler paragraph ${i + 1}: deliberate spacing keeps every margin note clear.`;
  }).join('\n\n');

  const raw = `# Backup Reading Notebook\n\nChapter 1: Afternoon Desk\n\n${ch1Paras}\n\nChapter 2: Wide Margins\n\n${ch2Paras}\n`;
  return getNodeBuffer().from(raw, 'utf8');
}

async function importBookToLibrary(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] },
  openNow = false
) {
  await page.goto('/#/library');
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readNowBtn = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNowBtn).toBeVisible({ timeout: 20_000 });
  if (openNow) {
    await readNowBtn.click();
    await expect(page.locator('[data-reader-toolbar="top"]')).toBeVisible();
  } else {
    await dialog.getByRole('button', { name: 'Close import dialog' }).click();
    await expect(dialog).toBeHidden();
  }
}

async function readDbSnapshot(page: Page) {
  return page.evaluate(async () => {
    return await new Promise<{
      books: Array<{
        id: string;
        title: string;
        format: string;
        contentSha256?: string;
        progress: {
          percentage: number;
          cfi?: string;
          page?: number;
          chapterIndex?: number;
          charOffset?: number;
        };
      }>;
      bookmarks: Array<{ id: string; bookId: string; title: string }>;
      highlights: Array<{ id: string; bookId: string; quote: string; note: string }>;
    }>((resolve, reject) => {
      const req = indexedDB.open('imthereader-library', 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['books', 'bookmarks', 'highlights'], 'readonly');
        const bReq = tx.objectStore('books').getAll();
        const mReq = tx.objectStore('bookmarks').getAll();
        const hReq = tx.objectStore('highlights').getAll();
        tx.oncomplete = () => {
          resolve({
            books: bReq.result,
            bookmarks: mReq.result,
            highlights: hReq.result,
          });
        };
      };
    });
  });
}

async function readDownloadText(page: Page, trigger: () => Promise<void>) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    trigger(),
  ]);
  const filename = download.suggestedFilename();
  const stream = await download.createReadStream();
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? getNodeBuffer().from(chunk) : chunk);
  }
  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return {
    filename,
    text: new TextDecoder('utf-8').decode(merged),
  };
}

async function uploadBackupFile(
  page: Page,
  filename: string,
  content: string
) {
  await page.locator('[data-testid="import-backup-input"]').setInputFiles({
    name: filename,
    mimeType: 'application/json',
    buffer: getNodeBuffer().from(content, 'utf8'),
  });
}

test.describe('ImTheReader — Local Metadata Backup & Restore', () => {
  test('exports metadata-only JSON for EPUB, PDF & TXT and restores exact positions, bookmarks, highlights, and preferences across clean profiles', async ({
    browser,
  }) => {
    const epubBuffer = await buildSampleEpubBuffer();
    const pdfBuffer = buildSamplePdfBuffer();
    const txtBuffer = buildSampleTxtBuffer();

    // ------------------------------------------------------------------
    // Context 1: Create reading state across all 3 formats & export JSON
    // ------------------------------------------------------------------
    const exportCtx = await browser.newContext({ acceptDownloads: true });
    const exportPage = await exportCtx.newPage();
    await exportPage.setViewportSize({ width: 1440, height: 900 });

    // 1) EPUB -> Chapter II bookmark + highlight
    await importBookToLibrary(
      exportPage,
      {
        name: 'harbor.epub',
        mimeType: 'application/epub+zip',
        buffer: epubBuffer,
      },
      true
    );
    const frame = exportPage.frameLocator('iframe').first();
    await expect(frame.locator('body p').first()).toBeVisible({
      timeout: 15_000,
    });
    await exportPage.getByRole('button', { name: 'Table of contents' }).click();
    const epubPanel = exportPage.locator('[data-reader-panel]');
    await epubPanel
      .getByRole('button', { name: /Chapter II: Quiet Harbor/i })
      .click();
    await expect(
      frame.locator('p', { hasText: 'EPUB Chapter Two Highlight Target' })
    ).toBeVisible({ timeout: 10_000 });
    await exportPage
      .getByRole('button', { name: 'Bookmark current location' })
      .click();
    await frame
      .locator('p', { hasText: 'EPUB Chapter Two Highlight Target' })
      .evaluate((el) => {
        const range = document.createRange();
        const textNode = el.firstChild!;
        range.setStart(textNode, 0);
        range.setEnd(textNode, 34);
        const doc = el.ownerDocument;
        const sel = doc.defaultView!.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
    const epubHlPopover = exportPage.locator('[data-highlight-popover="true"]');
    await expect(epubHlPopover).toBeVisible({ timeout: 10_000 });
    await epubHlPopover.getByRole('button', { name: 'Save Highlight' }).click();

    // 2) PDF -> Page 3 bookmark + highlight
    await importBookToLibrary(
      exportPage,
      {
        name: 'specimen.pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      },
      true
    );
    await expect(
      exportPage.locator('[data-pdf-page="1"] .textLayer span').first()
    ).toBeVisible({ timeout: 15_000 });
    await exportPage.getByRole('button', { name: 'Next page' }).first().click();
    await exportPage.getByRole('button', { name: 'Next page' }).first().click();
    await expect(
      exportPage.locator('[data-pdf-page="3"] .textLayer span').first()
    ).toBeVisible({ timeout: 15_000 });
    await exportPage
      .getByRole('button', { name: 'Bookmark current location' })
      .click();
    const p3TargetSpan = exportPage
      .locator('[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: 'PDF Page Three Highlight Anchor' })
      .first();
    await p3TargetSpan.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      el.closest('[data-pdf-page]')!.dispatchEvent(
        new MouseEvent('mouseup', { bubbles: true })
      );
    });
    const pdfHlPopover = exportPage.locator('[data-highlight-popover="true"]');
    await expect(pdfHlPopover).toBeVisible();
    await pdfHlPopover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(
      exportPage.locator('[data-pdf-page="3"] [data-highlight-id]')
    ).toBeVisible();

    // 3) TXT -> Chapter 2 bookmark + highlight
    await importBookToLibrary(
      exportPage,
      {
        name: 'notebook.txt',
        mimeType: 'text/plain',
        buffer: txtBuffer,
      },
      true
    );
    await exportPage.getByRole('button', { name: 'Table of contents' }).click();
    const txtPanel = exportPage.locator('[data-reader-panel]');
    await txtPanel
      .getByRole('button', { name: /Chapter 2: Wide Margins/i })
      .click();
    for (let i = 0; i < 6; i++) {
      if (
        await exportPage
          .getByText(/TXT Chapter Two Highlight Passage/i)
          .isVisible()
          .catch(() => false)
      ) {
        break;
      }
      await exportPage.getByRole('button', { name: 'Next page' }).first().click();
    }
    const txtPara = exportPage.locator('p', {
      hasText: 'TXT Chapter Two Highlight Passage',
    });
    await expect(txtPara).toBeVisible();
    await exportPage
      .getByRole('button', { name: 'Bookmark current location' })
      .click();
    await txtPara.evaluate((el) => {
      const range = document.createRange();
      const textNode = el.firstChild!;
      range.setStart(textNode, 0);
      range.setEnd(textNode, 33);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const txtHlPopover = exportPage.locator('[data-highlight-popover="true"]');
    await expect(txtHlPopover).toBeVisible();
    await txtHlPopover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(txtPara.locator('mark')).toBeVisible();

    // Wait for IndexedDB persistence of all 3 books + bookmarks + highlights
    await exportPage.waitForFunction(async () => {
      return await new Promise<boolean>((resolve) => {
        const req = indexedDB.open('imthereader-library', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['books', 'bookmarks', 'highlights'], 'readonly');
          const bReq = tx.objectStore('books').getAll();
          const mReq = tx.objectStore('bookmarks').getAll();
          const hReq = tx.objectStore('highlights').getAll();
          tx.oncomplete = () => {
            const pdf = (bReq.result as Array<{ format: string; progress: { page?: number } }>).find(
              (b) => b.format === 'pdf'
            );
            const txt = (bReq.result as Array<{ format: string; progress: { chapterIndex?: number; charOffset?: number } }>).find(
              (b) => b.format === 'txt'
            );
            resolve(
              bReq.result.length === 3 &&
                mReq.result.length === 3 &&
                hReq.result.length === 3 &&
                pdf?.progress.page === 3 &&
                txt?.progress.chapterIndex === 1 &&
                (txt?.progress.charOffset ?? 0) > 0
            );
          };
        };
      });
    });

    // Change Settings preferences
    await exportPage.goto('/#/settings');
    await exportPage.getByRole('button', { name: /Ink Dark/i }).click();
    await exportPage.getByRole('button', { name: /Sepia/i }).click();
    await exportPage
      .getByLabel(/Reading Typeface/i)
      .selectOption('jetbrains_mono');
    await exportPage.getByLabel(/Font Size/i).fill('23');

    await expect(
      exportPage.getByText(
        'Your backup contains reading metadata, bookmarks, highlights, notes and preferences. It does not contain your actual ebook files.'
      )
    ).toBeVisible();

    // Export Backup & inspect JSON
    const exported = await readDownloadText(exportPage, async () => {
      await exportPage.getByTestId('export-backup-btn').click();
    });

    expect(exported.filename).toMatch(/^imthereader-backup-\d{4}-\d{2}-\d{2}\.json$/);
    expect(exported.text).not.toContain('data:image/');
    expect(exported.text).not.toContain('%PDF-');
    expect(exported.text).not.toContain('epubLocationsCache');
    expect(exported.text).not.toContain('EPUB Chapter Two Highlight Target');
    expect(exported.text).not.toContain('PDF Page Three Highlight Anchor');
    expect(exported.text).not.toContain('TXT Chapter Two Highlight Passage');

    const backupObj = JSON.parse(exported.text) as {
      app: string;
      backupVersion: number;
      backupType: string;
      preferences: {
        websiteAppearance: string;
        reader: { readingTheme: string; fontFamily: string; fontSize: number };
      };
      books: Array<{
        identity: { title: string; format: string; sha256: string };
        progress: { percentage: number; location: { cfi?: string; page?: number; chapterIndex?: number } };
        bookmarks: unknown[];
        highlights: Array<{ anchor: Record<string, unknown> }>;
      }>;
    };

    expect(backupObj.app).toBe('ImTheReader');
    expect(backupObj.backupVersion).toBe(1);
    expect(backupObj.backupType).toBe('reading-metadata-only');
    expect(backupObj.preferences.websiteAppearance).toBe('dark');
    expect(backupObj.preferences.reader.readingTheme).toBe('sepia');
    expect(backupObj.preferences.reader.fontFamily).toBe('jetbrains_mono');
    expect(backupObj.preferences.reader.fontSize).toBe(23);
    expect(backupObj.books).toHaveLength(3);
    for (const b of backupObj.books) {
      expect(b.identity.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(b.bookmarks).toHaveLength(1);
      expect(b.highlights).toHaveLength(1);
    }

    await exportCtx.close();

    // ------------------------------------------------------------------
    // Context 2: Fresh clean browser profile (separate IndexedDB & storage)
    // ------------------------------------------------------------------
    const restoreCtx = await browser.newContext({ acceptDownloads: true });
    const restorePage = await restoreCtx.newPage();
    await restorePage.setViewportSize({ width: 1440, height: 900 });

    // A) Upload backup before any books exist -> reports all 3 unavailable & creates no fake books
    await restorePage.goto('/#/settings');
    await uploadBackupFile(restorePage, exported.filename, exported.text);
    const prePreview = restorePage.getByTestId('restore-preview');
    await expect(prePreview).toBeVisible();
    await expect(restorePage.getByTestId('unavailable-restore-books')).toContainText(
      'Backup Harbor EPUB'
    );
    await expect(restorePage.getByTestId('unavailable-restore-books')).toContainText(
      'specimen'
    );
    await expect(restorePage.getByTestId('unavailable-restore-books')).toContainText(
      'Backup Reading Notebook'
    );
    await expect(restorePage.getByTestId('matched-restore-books')).toHaveCount(0);
    await restorePage.getByRole('button', { name: 'Cancel' }).click();

    await restorePage.goto('/#/library');
    await expect(restorePage.getByText(/Backup Harbor EPUB/)).toHaveCount(0);

    // B) Re-import original ebook files (with renamed filenames to prove SHA-256 matching)
    await importBookToLibrary(restorePage, {
      name: 'renamed-harbor-copy.epub',
      mimeType: 'application/epub+zip',
      buffer: epubBuffer,
    });
    await importBookToLibrary(restorePage, {
      name: 'renamed-specimen-copy.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });
    await importBookToLibrary(restorePage, {
      name: 'renamed-notebook-copy.txt',
      mimeType: 'text/plain',
      buffer: txtBuffer,
    });

    // C) Import backup JSON -> all 3 books matched via SHA-256!
    await restorePage.goto('/#/settings');
    await uploadBackupFile(restorePage, exported.filename, exported.text);
    await expect(restorePage.getByTestId('restore-preview')).toBeVisible();
    await expect(restorePage.getByTestId('restore-preview')).toContainText(
      'SHA-256 verified matching'
    );
    await expect(restorePage.getByTestId('matched-restore-books')).toContainText(
      /Matched \(\d+% saved\)/
    );
    await expect(restorePage.getByTestId('unavailable-restore-books')).toHaveCount(0);

    await restorePage.getByTestId('confirm-restore-btn').click();
    const summary = restorePage.getByTestId('restore-summary');
    await expect(summary).toBeVisible({ timeout: 20_000 });
    await expect(summary).toContainText('Matched books updated: 3');
    await expect(summary).toContainText('Bookmarks added: 3');
    await expect(summary).toContainText('Highlights restored: 3');
    await expect(summary).toContainText('Preferences: Restored');

    // Preferences applied immediately
    await expect(restorePage.locator('html')).toHaveAttribute(
      'data-site-theme',
      'dark'
    );
    await expect(restorePage.getByLabel(/Reading Typeface/i)).toHaveValue(
      'jetbrains_mono'
    );
    await expect(restorePage.getByLabel(/Font Size/i)).toHaveValue('23');

    const restoredDb = await readDbSnapshot(restorePage);
    expect(restoredDb.books).toHaveLength(3);
    expect(restoredDb.bookmarks).toHaveLength(3);
    expect(restoredDb.highlights).toHaveLength(3);

    // D) Open each book from My Library and verify restored position, bookmark, and locally reconstructed highlight
    // 1. TXT book
    await restorePage.goto('/#/library');
    await restorePage.getByText('Backup Reading Notebook').first().click();
    await restorePage.getByRole('button', { name: 'Continue Reading' }).click();
    await expect(
      restorePage.getByText(/TXT Chapter Two Highlight Passage/i)
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      restorePage.locator('p', { hasText: 'TXT Chapter Two Highlight Passage' }).locator('mark')
    ).toBeVisible();

    // 2. PDF book (re-imported under renamed filename, still matched via SHA-256)
    await restorePage.goto('/#/library');
    await restorePage.getByText('renamed specimen copy').first().click();
    await restorePage.getByRole('button', { name: 'Continue Reading' }).click();
    await expect(restorePage.locator('[data-pdf-page="3"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      restorePage.locator('[data-pdf-page="3"] [data-highlight-id]')
    ).toBeVisible({ timeout: 15_000 });

    // 3. EPUB book
    await restorePage.goto('/#/library');
    await restorePage.getByText('Backup Harbor EPUB').first().click();
    await restorePage.getByRole('button', { name: 'Continue Reading' }).click();
    const restoredEpubFrame = restorePage.frameLocator('iframe').first();
    await expect(
      restoredEpubFrame.locator('p', { hasText: 'EPUB Chapter Two Highlight Target' })
    ).toBeVisible({ timeout: 15_000 });
    await restorePage.getByRole('button', { name: 'Table of contents' }).click();
    await restorePage
      .locator('[data-reader-panel]')
      .getByRole('button', { name: 'Notes' })
      .click();
    await expect(restorePage.locator('[data-reader-panel]')).toContainText(
      'EPUB Chapter Two Highlight Target'
    );

    await restoreCtx.close();
  });

  test('handles invalid JSON, unsupported versions, modified book mismatches, duplicate imports, progress conflicts, and offline backup/restore safely', async ({
    browser,
  }) => {
    const txtBuffer = buildSampleTxtBuffer();
    const modifiedTxtBuffer = buildSampleTxtBuffer('modified');

    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1366, height: 768 });

    // Setup TXT book in Chapter 2 with a bookmark & highlight, then export backup
    await importBookToLibrary(
      page,
      {
        name: 'conflict-test.txt',
        mimeType: 'text/plain',
        buffer: txtBuffer,
      },
      true
    );
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page
      .locator('[data-reader-panel]')
      .getByRole('button', { name: /Chapter 2: Wide Margins/i })
      .click();
    await expect(
      page.getByText(/Chapter two filler paragraph/i).first()
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Bookmark current location' })
      .click();
    await page.waitForFunction(async () => {
      return await new Promise<boolean>((resolve) => {
        const req = indexedDB.open('imthereader-library', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['books', 'bookmarks'], 'readonly');
          const bReq = tx.objectStore('books').getAll();
          const mReq = tx.objectStore('bookmarks').getAll();
          tx.oncomplete = () =>
            resolve(
              bReq.result[0]?.progress?.chapterIndex === 1 &&
                mReq.result.length === 1
            );
        };
      });
    });

    await page.goto('/#/settings');
    const exported = await readDownloadText(page, async () => {
      await page.getByTestId('export-backup-btn').click();
    });

    // 1. Invalid JSON & unsupported version & embedded binary fields rejected
    await uploadBackupFile(page, 'broken.json', '{not valid json');
    await expect(page.getByTestId('backup-error')).toBeVisible();

    const wrongVersion = {
      ...JSON.parse(exported.text),
      backupVersion: 2,
    };
    await uploadBackupFile(page, 'v2.json', JSON.stringify(wrongVersion));
    await expect(page.getByTestId('backup-error')).toContainText(
      /Unsupported backup version/i
    );

    const withBinary = {
      ...JSON.parse(exported.text),
      fileData: 'FAKE_BINARY',
    };
    await uploadBackupFile(page, 'binary.json', JSON.stringify(withBinary));
    await expect(page.getByTestId('backup-error')).toContainText(/binary/i);

    // 2. Import same backup twice -> 0 duplicates
    await uploadBackupFile(page, exported.filename, exported.text);
    await expect(page.getByTestId('restore-preview')).toContainText(
      'Bookmarks to add: 0 (1 already saved)'
    );
    await page.getByTestId('confirm-restore-btn').click();
    await expect(page.getByTestId('restore-summary')).toContainText(
      'Bookmarks added: 0'
    );
    expect((await readDbSnapshot(page)).bookmarks).toHaveLength(1);

    // 3. Create newer local progress in Chapter 1, then restore with conflict resolution
    await page.waitForTimeout(50);
    await page.goto('/#/library');
    await page.getByText('Backup Reading Notebook').first().click();
    await page.getByRole('button', { name: 'Continue Reading' }).click();
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page
      .locator('[data-reader-panel]')
      .getByRole('button', { name: /Chapter 1: Afternoon Desk/i })
      .click();
    await page.waitForFunction(async () => {
      return await new Promise<boolean>((resolve) => {
        const req = indexedDB.open('imthereader-library', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('books', 'readonly');
          const bReq = tx.objectStore('books').getAll();
          tx.oncomplete = () => resolve(bReq.result[0]?.progress?.chapterIndex === 0);
        };
      });
    });

    await page.goto('/#/settings');
    await uploadBackupFile(page, exported.filename, exported.text);
    const conflictBox = page.locator('[data-testid^="progress-conflict-"]').first();
    await expect(conflictBox).toBeVisible();
    // Default keeps newer local progress (Chapter 1, percentage < 50)
    await page.getByTestId('confirm-restore-btn').click();
    await expect(page.getByTestId('restore-summary')).toContainText(
      'Kept newer local progress on 1 book(s)'
    );
    expect((await readDbSnapshot(page)).books[0].progress.chapterIndex).toBe(0);

    // Now test offline restore + selecting "Use older backup position"
    await ctx.setOffline(true);
    const offlineExport = await readDownloadText(page, async () => {
      await page.getByTestId('export-backup-btn').click();
    });
    expect(offlineExport.filename).toMatch(/^imthereader-backup-/);

    await uploadBackupFile(page, exported.filename, exported.text);
    await page
      .locator('[data-testid^="progress-conflict-"]')
      .getByLabel(/Use older backup position/i)
      .check();
    await page.getByTestId('confirm-restore-btn').click();
    await expect(page.getByTestId('restore-summary')).toContainText(
      'Applied older backup progress on 1 book(s)'
    );
    expect((await readDbSnapshot(page)).books[0].progress.chapterIndex).toBe(1);
    await ctx.setOffline(false);

    // 4. Modified book file with same title in another clean context must NOT match
    const mismatchCtx = await browser.newContext();
    const mismatchPage = await mismatchCtx.newPage();
    await importBookToLibrary(mismatchPage, {
      name: 'modified-edition.txt',
      mimeType: 'text/plain',
      buffer: modifiedTxtBuffer,
    });
    await mismatchPage.goto('/#/settings');
    await uploadBackupFile(mismatchPage, exported.filename, exported.text);
    await expect(
      mismatchPage.getByTestId('unavailable-restore-books')
    ).toContainText(/SHA-256 file fingerprint does not match/i);
    await expect(
      mismatchPage.getByTestId('matched-restore-books')
    ).toHaveCount(0);
    await mismatchCtx.close();

    await ctx.close();
  });
});
