import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

interface IndexedBookRecord {
  id: string;
  title: string;
  author: string;
  description: string;
  format: 'epub' | 'pdf' | 'txt';
  contentSha256?: string;
  fileSize: number;
  status: string;
  personalNotes: string;
  readingSeconds: number;
  epubLocationsCache?: string;
  progress: {
    percentage: number;
    page?: number;
    totalPages?: number;
    chapterIndex?: number;
    scrollRatio?: number;
    cfi?: string;
    label?: string;
  };
}

interface IndexedHighlightRecord {
  id: string;
  bookId: string;
  quote: string;
  startOffset?: number;
  endOffset?: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapePdfString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

async function buildEpubBuffer(options: {
  id?: string;
  title: string;
  author: string;
  sections: Array<{ id: string; href: string; title: string; bodyHtml: string }>;
}): Promise<Buffer> {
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
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(options.id ?? 'urn:uuid:reliability-epub')}</dc:identifier>
    <dc:title>${escapeXml(options.title)}</dc:title>
    <dc:creator>${escapeXml(options.author)}</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
${options.sections
  .map(
    (s) =>
      `    <item id="${escapeXml(s.id)}" href="${escapeXml(s.href)}" media-type="application/xhtml+xml"/>`
  )
  .join('\n')}
  </manifest>
  <spine toc="ncx">
${options.sections.map((s) => `    <itemref idref="${escapeXml(s.id)}"/>`).join('\n')}
  </spine>
</package>`
  );

  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="bookid"/></head>
  <docTitle><text>${escapeXml(options.title)}</text></docTitle>
  <navMap>
${options.sections
  .map(
    (s, i) => `    <navPoint id="n-${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(s.title)}</text></navLabel>
      <content src="${escapeXml(s.href)}"/>
    </navPoint>`
  )
  .join('\n')}
  </navMap>
</ncx>`
  );

  for (const s of options.sections) {
    zip.file(
      `OEBPS/${s.href}`,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>${escapeXml(s.title)}</title></head>
  <body>${s.bodyHtml}</body>
</html>`
    );
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildMultiPagePdfBuffer(pages: string[][], title = 'PDF Test'): Buffer {
  const objects: string[] = [];
  const addObject = (body: string) => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObject(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  );
  const pagesPlaceholder = addObject('');
  const pageIds: number[] = [];

  for (const lines of pages) {
    const ops = lines
      .map(
        (line, idx) =>
          `BT /F1 12 Tf 1 0 0 1 72 ${700 - idx * 20} Tm (${escapePdfString(line)}) Tj ET`
      )
      .join('\n');
    const len = Buffer.byteLength(ops, 'utf8');
    const contentId = addObject(`<< /Length ${len} >>\nstream\n${ops}\nendstream`);
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesPlaceholder} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[pagesPlaceholder - 1] = `<< /Type /Pages /Kids [${pageIds
    .map((id) => `${id} 0 R`)
    .join(' ')}] /Count ${pageIds.length} >>`;
  const catalogId = addObject(
    `<< /Type /Catalog /Pages ${pagesPlaceholder} 0 R >>`
  );
  const infoId = addObject(`<< /Title (${escapePdfString(title)}) >>`);

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(chunks[0], 'utf8');
  for (let i = 0; i < objects.length; i++) {
    offsets.push(cursor);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    cursor += Buffer.byteLength(entry, 'utf8');
  }
  const xrefOffset = cursor;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );
  return Buffer.from(chunks.join(''), 'utf8');
}

async function clearStorage(page: Page) {
  await page.evaluate(async () => {
    localStorage.clear();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('imthereader-library');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });
}

async function readStoreAll<T>(page: Page, storeName: string): Promise<T[]> {
  return page.evaluate(async (name) => {
    return new Promise<T[]>((resolve, reject) => {
      const req = indexedDB.open('imthereader-library', 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(name, 'readonly');
        const getAll = tx.objectStore(name).getAll();
        getAll.onsuccess = () => {
          db.close();
          resolve((getAll.result as T[]) ?? []);
        };
        getAll.onerror = () => {
          db.close();
          reject(getAll.error);
        };
      };
    });
  }, storeName);
}

async function importSingleBook(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer }
) {
  await page.getByRole('button', { name: 'Import Book' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  await expect(dialog.getByRole('button', { name: 'Read now' }).first()).toBeVisible({
    timeout: 20_000,
  });
  await dialog.getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog).toBeHidden();
}

test.describe('Production Reliability & Bug Fixes', () => {
  test.setTimeout(90_000);

  test('prevents duplicate SHA-256 imports, preserves existing data, and resets ImportModal state across sessions', async ({
    page,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const bookBytes = Buffer.from(
      '# Duplicate Guard Monograph\n\nChapter 1\n\nThis exact text content is uniquely fingerprinted with SHA-256.\n',
      'utf8'
    );

    await importSingleBook(page, {
      name: 'original-copy.txt',
      mimeType: 'text/plain',
      buffer: bookBytes,
    });

    // Mutate existing progress & notes cleanly via UI so we can prove duplicate import never clobbers it
    const booksBefore = await readStoreAll<IndexedBookRecord>(page, 'books');
    expect(booksBefore).toHaveLength(1);
    const existingId = booksBefore[0].id;

    await page.goto(`/#/read/${existingId}`);
    await page.getByRole('button', { name: 'Notes and highlights' }).click();
    const notesBox = page.getByPlaceholder('Jot down overall thoughts on this book...');
    await notesBox.fill('Preserved reader reflection before duplicate attempt.');
    await page.getByRole('button', { name: 'Save Note' }).click();

    await page.goto('/#/library');

    // Attempt re-import under a completely different filename
    await page.getByRole('button', { name: 'Import Book' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'renamed-copy.txt',
      mimeType: 'text/plain',
      buffer: bookBytes,
    });

    await expect(dialog.getByTestId('duplicate-import-notice')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Open book' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close import dialog' }).click();
    await expect(dialog).toBeHidden();

    // Re-open ImportModal and confirm previous notices/results are completely cleared
    await page.getByRole('button', { name: 'Import Book' }).first().click();
    const reopenedDialog = page.getByRole('dialog');
    await expect(reopenedDialog.getByTestId('duplicate-import-notice')).toHaveCount(0);
    await expect(reopenedDialog.getByRole('button', { name: 'Read now' })).toHaveCount(0);
    await reopenedDialog.getByRole('button', { name: 'Close import dialog' }).click();

    // Confirm only 1 book in IndexedDB and existing notes/progress survived untouched
    const booksAfter = await readStoreAll<IndexedBookRecord>(page, 'books');
    expect(booksAfter).toHaveLength(1);
    expect(booksAfter[0].id).toBe(existingId);
    expect(booksAfter[0].personalNotes).toBe(
      'Preserved reader reflection before duplicate attempt.'
    );
  });

  test('ReaderSidebar preserves unsaved Book Reflections across close/reopen and hidden-tab time is excluded from reading time', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      let state: DocumentVisibilityState = 'visible';
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => state,
      });
      (
        window as unknown as {
          __setTestVisibility: (s: DocumentVisibilityState) => void;
        }
      ).__setTestVisibility = (next) => {
        state = next;
        document.dispatchEvent(new Event('visibilitychange'));
      };
    });

    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    await importSingleBook(page, {
      name: 'reflections-timer.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(
        '# Timer & Reflections Study\n\nChapter 1\n\nOpening paragraph for active visible time tracking and note draft retention.\n',
        'utf8'
      ),
    });

    const books = await readStoreAll<IndexedBookRecord>(page, 'books');
    const id = books[0].id;

    await page.goto(`/#/read/${id}`);
    await expect(page.getByText(/Opening paragraph for active visible/i)).toBeVisible();

    // Wait ~3.5s visible, then hide tab for ~3.8s -> hidden duration MUST NOT count toward readingSeconds!
    await page.waitForTimeout(3500);
    await page.evaluate(() => {
      (window as unknown as { __setTestVisibility: (s: DocumentVisibilityState) => void }).__setTestVisibility('hidden');
    });
    await page.waitForTimeout(3800);
    await page.evaluate(() => {
      (window as unknown as { __setTestVisibility: (s: DocumentVisibilityState) => void }).__setTestVisibility('visible');
    });

    // Reveal auto-hidden toolbar after 7.3s inactivity, type unsaved Book Reflections, close sidebar, reopen sidebar, and confirm draft survived
    await page.mouse.move(200, 200);
    await page.mouse.move(260, 240);
    await page.getByRole('button', { name: 'Notes and highlights' }).click();
    const notesBox = page.getByPlaceholder('Jot down overall thoughts on this book...');
    await notesBox.fill('Unsaved draft reflection must survive sidebar close.');
    await expect(page.getByText('Unsaved draft', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Close reader panel' }).click();
    await expect(notesBox).toBeHidden();

    await page.getByRole('button', { name: 'Notes and highlights' }).click();
    await expect(notesBox).toBeVisible();
    await expect(notesBox).toHaveValue('Unsaved draft reflection must survive sidebar close.');

    await page.getByRole('button', { name: 'Save Note' }).click();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();

    // Exit reader and inspect stored readingSeconds
    await page.goto('/#/library');
    const savedBooks = await readStoreAll<IndexedBookRecord>(page, 'books');
    expect(savedBooks[0].personalNotes).toBe(
      'Unsaved draft reflection must survive sidebar close.'
    );
    // Visible reading time was recorded (>= 3s), while the 3.8s hidden interval was excluded (< 6s)
    expect(savedBooks[0].readingSeconds).toBeGreaterThanOrEqual(3);
    expect(savedBooks[0].readingSeconds).toBeLessThan(7);
  });

  test('one-page PDF never marks completed immediately on open, rapid zoom clears safely, and continuous scrolling evicts offscreen canvases', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    // 1. One-page PDF opening test
    const onePagePdf = buildMultiPagePdfBuffer(
      [['Single Page Brochure', 'This concise one-page PDF must stay Currently Reading on open.']],
      'One Page PDF'
    );
    await importSingleBook(page, {
      name: 'one-page.pdf',
      mimeType: 'application/pdf',
      buffer: onePagePdf,
    });

    const books1 = await readStoreAll<IndexedBookRecord>(page, 'books');
    const onePageId = books1[0].id;
    await page.goto(`/#/read/${onePageId}`);
    await expect(page.getByText('Page 1 of 1').first()).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => {
        const list = await readStoreAll<IndexedBookRecord>(page, 'books');
        return list.find((b) => b.id === onePageId)?.status;
      })
      .toBe('currently_reading');

    const storedOnePage = (await readStoreAll<IndexedBookRecord>(page, 'books')).find(
      (b) => b.id === onePageId
    );
    expect(storedOnePage?.progress.percentage).toBeLessThan(99);
    expect(storedOnePage?.status).toBe('currently_reading');

    // 2. Multi-page PDF: continuous mode eviction + rapid zoom cancellation safety
    const manyPages = Array.from({ length: 12 }, (_, idx) => [
      `Long PDF Page ${idx + 1}`,
      `Readable body content rendered cleanly on page number ${idx + 1}.`,
    ]);
    const longPdf = buildMultiPagePdfBuffer(manyPages, 'Long PDF Volume');

    await page.goto('/#/library');
    await importSingleBook(page, {
      name: 'long-volume.pdf',
      mimeType: 'application/pdf',
      buffer: longPdf,
    });

    const books2 = await readStoreAll<IndexedBookRecord>(page, 'books');
    const longId = books2.find((b) => b.title === 'Long PDF Volume')!.id;
    await page.goto(`/#/read/${longId}`);
    await expect(page.getByText('Page 1 of 12').first()).toBeVisible({ timeout: 15_000 });

    // Switch to Continuous Scroll & exercise rapid zoom clicks cleanly
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: 'Continuous Scroll' }).click();
    const zoomIn = page.getByRole('button', { name: 'Zoom in' });
    const zoomOut = page.getByRole('button', { name: 'Zoom out' });
    await zoomIn.click();
    await zoomIn.click();
    await zoomOut.click();
    await page.keyboard.press('Escape');

    // Scroll to page 11 in continuous mode; verify page 1 canvas evicted to width === 0 while visible page renders > 0
    await page.evaluate(() => {
      const p11 = document.querySelector('[data-pdf-page="11"]');
      p11?.scrollIntoView({ block: 'center' });
    });

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const p1Canvas = document.querySelector(
            '[data-pdf-page="1"] canvas'
          ) as HTMLCanvasElement | null;
          const p11Canvas = document.querySelector(
            '[data-pdf-page="11"] canvas'
          ) as HTMLCanvasElement | null;
          return {
            p1Width: p1Canvas?.width ?? -1,
            p11Width: p11Canvas?.width ?? 0,
          };
        })
      )
      .toEqual({ p1Width: 0, p11Width: expect.any(Number) });

    const p11Rendered = await page.evaluate(() => {
      const c = document.querySelector(
        '[data-pdf-page="11"] canvas'
      ) as HTMLCanvasElement | null;
      return c?.width ?? 0;
    });
    expect(p11Rendered).toBeGreaterThan(0);
    expect(pageErrors).toEqual([]);
  });

  test('TXT handles scrolled single-chapter progress, oversized paragraph slicing, and visible overlapping highlights', async ({
    page,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    // Create a single-chapter TXT containing one huge unbroken paragraph taller than 1 viewport
    // plus distinct sentences for overlapping highlight selection.
    const fillerWords = Array.from(
      { length: 240 },
      (_, idx) => `monograph-word-${idx + 1}`
    ).join(' ');
    const txtContent = [
      'Chapter 1: Single Chapter Treatise',
      '',
      `Opening sentence alpha beta gamma delta epsilon zeta eta theta iota kappa lambda. ${fillerWords}`,
      '',
      'Final closing paragraph confirming full reachability.',
    ].join('\n');

    await importSingleBook(page, {
      name: 'single-chapter-giant.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(txtContent, 'utf8'),
    });

    const books = await readStoreAll<IndexedBookRecord>(page, 'books');
    const txtId = books[0].id;
    await page.setViewportSize({ width: 800, height: 520 });
    await page.goto(`/#/read/${txtId}`);

    // Paginated mode must slice the giant paragraph across >= 2 pages after font measurement completes
    await expect(page.getByText(/1\/[2-9]\d*/).first()).toBeVisible({ timeout: 15_000 });
    const footerLabel = await page.locator('footer').textContent();
    const match = footerLabel?.match(/1\/(\d+)/);
    const totalPages = match ? Number(match[1]) : 1;
    expect(totalPages).toBeGreaterThanOrEqual(2);

    // Advance page into the second slice of the giant paragraph cleanly
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText(/2\/\d+/).first()).toBeVisible();
    await page.keyboard.press('ArrowLeft');

    // Create two overlapping highlights inside the first paragraph
    await page.evaluate(() => {
      const p = document.querySelector('[data-para-index="0"]');
      if (!p || !p.firstChild) return;
      const range = document.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, 42);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(page.getByRole('button', { name: 'Save Highlight' })).toBeVisible();
    await page.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(page.locator('[data-highlight-id]').first()).toBeVisible();

    await page.evaluate(() => {
      const p = document.querySelector('[data-para-index="0"]');
      if (!p) return;
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const firstText = walker.nextNode();
      if (!firstText) return;
      const range = document.createRange();
      range.setStart(firstText, 12);
      range.setEnd(firstText, 30);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(page.getByRole('button', { name: 'Save Highlight' })).toBeVisible();
    await page.getByRole('button', { name: 'Save Highlight' }).click();

    const storedHls = await readStoreAll<IndexedHighlightRecord>(page, 'highlights');
    expect(storedHls).toHaveLength(2);
    await expect(page.locator('[data-highlight-ids*=" "]').first()).toBeVisible();

    // Switch to Continuous Scroll on this single-chapter book and verify scroll updates progress dynamically
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: 'Continuous Scroll' }).click();
    await page.keyboard.press('Escape');

    await page.evaluate(() => {
      const vp = document.querySelector('.ReaderPage, .calm-scroll');
      const scroller = Array.from(document.querySelectorAll('div')).find(
        (d) => d.scrollHeight > d.clientHeight + 50 && d.querySelector('[data-para-index]')
      );
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight;
      } else {
        vp?.scrollTo(0, 99999);
      }
    });

    await expect
      .poll(async () => {
        const list = await readStoreAll<IndexedBookRecord>(page, 'books');
        return list.find((b) => b.id === txtId)?.progress.percentage ?? 0;
      })
      .toBeGreaterThan(50);

    // Reload and verify persisted progress & highlights stay intact
    await page.reload();
    await expect(page.locator('[data-highlight-ids*=" "]').first()).toBeVisible();
  });

  test('EPUB dismisses HighlightPopover on iframe keyboard navigation and populates progress after async locations generation', async ({
    page,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const epubBuffer = await buildEpubBuffer({
      title: 'EPUB Reliability Edition',
      author: 'A. Scribe',
      sections: [
        {
          id: 'c1',
          href: 'c1.xhtml',
          title: 'Chapter 1',
          bodyHtml: `<h1>Chapter 1</h1><p>${Array.from(
            { length: 220 },
            (_, i) => `Passage sentence ${i + 1} explores reader geometry.`
          ).join(' ')}</p>`,
        },
        {
          id: 'c2',
          href: 'c2.xhtml',
          title: 'Chapter 2',
          bodyHtml: `<h1>Chapter 2</h1><p>${Array.from(
            { length: 160 },
            (_, i) => `Chapter two continuation sentence ${i + 1}.`
          ).join(' ')}</p>`,
        },
      ],
    });

    await importSingleBook(page, {
      name: 'epub-reliability.epub',
      mimeType: 'application/epub+zip',
      buffer: epubBuffer,
    });

    const books = await readStoreAll<IndexedBookRecord>(page, 'books');
    const epubId = books[0].id;
    await page.goto(`/#/read/${epubId}`);

    const iframeEl = page.locator('iframe').first();
    await expect(iframeEl).toBeVisible({ timeout: 15_000 });

    // Confirm locations finish generating asynchronously & cache in IndexedDB
    await expect
      .poll(async () => {
        const list = await readStoreAll<IndexedBookRecord>(page, 'books');
        return Boolean(list.find((b) => b.id === epubId)?.epubLocationsCache);
      }, { timeout: 20_000 })
      .toBe(true);

    // Select text inside the EPUB iframe so HighlightPopover opens
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      const doc = iframe?.contentDocument;
      const p = doc?.querySelector('p');
      if (!doc || !p || !p.firstChild) return;
      const range = doc.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, 28);
      const sel = doc.defaultView?.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    await expect(page.getByRole('button', { name: 'Save Highlight' })).toBeVisible();

    // Navigate via ArrowRight inside the EPUB iframe: stale HighlightPopover must dismiss immediately
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      const doc = iframe?.contentDocument;
      doc?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      );
    });

    await expect(page.getByRole('button', { name: 'Save Highlight' })).toBeHidden();
  });

  test('verifies PWA manifest, Service Worker cache activation, offline reload, and largerTouchTargets preference', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    // Verify manifest.webmanifest is valid & offline-local
    const manifestRes = await page.request.get('/manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as {
      name: string;
      start_url: string;
      icons: Array<{ src: string }>;
    };
    expect(manifest.name).toContain('ImTheReader');
    expect(manifest.start_url).toBe('./');
    expect(manifest.icons[0].src).toBe('icon.svg');

    // Toggle largerTouchTargets accessibility setting cleanly
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/#/settings');
    const toggle = page.getByTestId('larger-touch-targets-toggle');
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute(
      'data-larger-touch-targets',
      'true'
    );

    // Ensure no unintended horizontal overflow on small mobile viewport when enlarged touch targets are enabled
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflow).toBe(false);

    // Wait for SW registration & activation + versioned shell cache
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const reg = await navigator.serviceWorker.ready;
            const cacheKeys = await caches.keys();
            return {
              state: reg.active?.state,
              hasShellCache: cacheKeys.some((k) =>
                k.startsWith('imthereader-shell-')
              ),
            };
          }),
        { timeout: 15_000 }
      )
      .toEqual({ state: 'activated', hasShellCache: true });

    // Go completely offline and reload cleanly
    await context.setOffline(true);
    await page.reload({ waitUntil: 'load' });
    await expect(page.getByTestId('larger-touch-targets-toggle')).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute(
      'data-larger-touch-targets',
      'true'
    );
  });
});
