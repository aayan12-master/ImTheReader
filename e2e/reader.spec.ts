import { test, expect, type Page } from 'playwright/test';
import JSZip from 'jszip';

const DUPLICATE_TOAST_TEXT =
  "You've already bookmarked this reading position.";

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

/**
 * Builds a minimal valid 2-chapter EPUB 3 archive in memory with multiple paragraphs per chapter.
 */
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

  const chapter1Paragraphs = Array.from({ length: 18 }, (_, i) => {
    if (i === 5) {
      return `<p>EPUB Chapter One Landmark Anchor: morning rain settled gently across the cedar courtyard while the brass lamp stayed lit.</p>`;
    }
    return `<p>Chapter one paragraph ${i + 1}: steady literary prose continues across the page so pagination and scrolled views both contain generous surrounding context for reading.</p>`;
  }).join('\n');

  const chapter2Paragraphs = Array.from({ length: 16 }, (_, i) => {
    if (i === 5) {
      return `<p>EPUB Chapter Two Preceding Paragraph: quiet harbor footsteps echoed before sunrise.</p>`;
    }
    if (i === 6) {
      return `<p>EPUB Chapter Two Highlight Target: lantern light reflected off quiet harbor water before dawn arrived.</p>`;
    }
    if (i === 7) {
      return `<p>EPUB Chapter Two Following Paragraph: steady morning wind cleared the mist along the pier.</p>`;
    }
    return `<p>Chapter two paragraph ${i + 1}: unhurried evening reflections keep multiple preceding and following sentences visible around every saved passage.</p>`;
  }).join('\n');

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter I: Morning Rain</title></head>
  <body>
    <h1>Chapter I: Morning Rain</h1>
    ${chapter1Paragraphs}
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
    ${chapter2Paragraphs}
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
    <dc:identifier id="uid">imthereader-e2e-epub</dc:identifier>
    <dc:title>E2E Quiet Harbor EPUB</dc:title>
    <dc:creator>Test Author</dc:creator>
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

/**
 * Builds a minimal valid 3-page PDF 1.4 binary with selectable Helvetica text on each page.
 */
function buildSamplePdfBuffer(): BinaryPayload['buffer'] {
  const Buf = getNodeBuffer();
  const escapePdfStr = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const pagesText = [
    [
      'PDF Page One Opening Paragraph',
      'First page context line before any target passage.',
      'First page closing summary line.',
    ],
    [
      'PDF Page Two Preceding Paragraph',
      'PDF Page Two Distinct Passage: botanical ink dries evenly on warm cotton rag paper.',
      'PDF Page Two Following Context Paragraph.',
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

/**
 * Builds a multi-chapter plain TXT fixture with unique searchable landmark phrases.
 */
function buildSampleTxtBuffer(): BinaryPayload['buffer'] {
  const ch1Paras = Array.from({ length: 16 }, (_, i) => {
    if (i === 6) {
      return `TXT Chapter One Preceding Context: warm wood grain caught the early afternoon stillness.`;
    }
    if (i === 7) {
      return `TXT Chapter One Anchor Passage: golden afternoon light fell across the oak reading desk while the clock ticked softly.`;
    }
    if (i === 8) {
      return `TXT Chapter One Following Context: a linen bookmark rested beside the open fountain pen.`;
    }
    return `Chapter one filler paragraph ${i + 1}: calm typography ensures that preceding and following paragraphs stay clearly readable during long study sessions.`;
  }).join('\n\n');

  const ch2Paras = Array.from({ length: 16 }, (_, i) => {
    if (i === 8) {
      return `TXT Chapter Two Preceding Context: quiet pages waited beside the brass reading lamp.`;
    }
    if (i === 9) {
      return `TXT Chapter Two Highlight Passage: cobalt ink dried along the wide margins of the traveler notebook.`;
    }
    if (i === 10) {
      return `TXT Chapter Two Following Context: gentle shadow stretched across the desk corner.`;
    }
    return `Chapter two filler paragraph ${i + 1}: deliberate line height and balanced measure maintain context around every annotated passage.`;
  }).join('\n\n');

  const raw = `# E2E Reading Notebook\n\nChapter 1: Afternoon Desk\n\n${ch1Paras}\n\nChapter 2: Wide Margins\n\n${ch2Paras}\n`;
  return getNodeBuffer().from(raw, 'utf8');
}

async function importAndOpenBook(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] }
) {
  await page.goto('/');
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const fileInput = dialog.locator('input[type="file"]');
  await fileInput.setInputFiles(file);
  const readNowBtn = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNowBtn).toBeVisible({ timeout: 20_000 });
  await readNowBtn.click();
  await expect(page.locator('[data-reader-toolbar="top"]')).toBeVisible();
}

async function countBookmarksInIndexedDb(page: Page, bookTitleSubstring: string) {
  return page.evaluate(async (needle) => {
    return await new Promise<number>((resolve, reject) => {
      const req = indexedDB.open('imthereader-library', 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['books', 'bookmarks'], 'readonly');
        const booksReq = tx.objectStore('books').getAll();
        const bmReq = tx.objectStore('bookmarks').getAll();
        tx.oncomplete = () => {
          const books = booksReq.result as Array<{ id: string; title: string }>;
          const matching = books.find((b) => b.title.includes(needle));
          if (!matching) {
            resolve(0);
            return;
          }
          const bms = (bmReq.result as Array<{ bookId: string }>).filter(
            (bm) => bm.bookId === matching.id
          );
          resolve(bms.length);
        };
      };
    });
  }, bookTitleSubstring);
}

test.describe('ImTheReader — Reader Panel, Duplicate Bookmarks & Exact Navigation', () => {
  test('Reader Panel opens on the left across desktop, tablet, and mobile without overlapping header or failing in immersive mode', async ({
    page,
  }) => {
    await importAndOpenBook(page, {
      name: 'panel-layout.txt',
      mimeType: 'text/plain',
      buffer: buildSampleTxtBuffer(),
    });

    const viewports = [
      { width: 1440, height: 900 },
      { width: 1366, height: 768 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
      { width: 360, height: 800 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      const contentsBtn = page.getByRole('button', { name: 'Table of contents' });
      await contentsBtn.click();

      const panel = page.locator('[data-reader-panel]');
      await expect(panel).toBeVisible();

      const headerBox = await page
        .locator('[data-reader-toolbar="top"]')
        .boundingBox();
      const panelBox = await panel.boundingBox();
      expect(headerBox).not.toBeNull();
      expect(panelBox).not.toBeNull();

      expect(panelBox!.x).toBeLessThan(vp.width / 2);
      expect(panelBox!.x).toBeGreaterThanOrEqual(0);
      expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(vp.width);
      expect(panelBox!.y).toBeGreaterThanOrEqual(
        headerBox!.y + headerBox!.height - 1
      );
      expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(vp.height);

      for (const tabLabel of ['Contents', 'Notes', 'Marks', 'Search']) {
        await expect(panel.getByRole('button', { name: tabLabel })).toBeVisible();
      }
      const closeBtn = panel.getByRole('button', { name: 'Close reader panel' });
      await expect(closeBtn).toBeVisible();
      await closeBtn.click();
      await expect(panel).toBeHidden();
    }

    // Verify immersive mode keeps left-aligned header clearance
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await page.keyboard.press('t');
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await expect(panel).toBeVisible();
    const headerBox = await page
      .locator('[data-reader-toolbar="top"]')
      .boundingBox();
    const panelBox = await panel.boundingBox();
    expect(panelBox!.x).toBeLessThan(720);
    expect(panelBox!.y).toBeGreaterThanOrEqual(
      headerBox!.y + headerBox!.height - 1
    );
  });

  test('TXT: prevents duplicate bookmarks (including rapid clicks), navigates to exact bookmark & highlight with pulse, and survives typography/refresh/offline', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await importAndOpenBook(page, {
      name: 'reading-notebook.txt',
      mimeType: 'text/plain',
      buffer: buildSampleTxtBuffer(),
    });

    // Advance until Chapter 1 Anchor Passage is visible mid-chapter
    for (let i = 0; i < 6; i++) {
      if (
        await page
          .getByText(/TXT Chapter One Anchor Passage/i)
          .isVisible()
          .catch(() => false)
      ) {
        break;
      }
      await page.getByRole('button', { name: 'Next page' }).first().click();
    }
    await expect(
      page.getByText(/TXT Chapter One Anchor Passage/i)
    ).toBeVisible();

    const bookmarkBtn = page.getByRole('button', {
      name: 'Bookmark current location',
    });

    await bookmarkBtn.click();
    await expect(page.locator('[data-bookmark-toast]')).toHaveText(
      /Bookmark saved/
    );
    expect(await countBookmarksInIndexedDb(page, 'Reading Notebook')).toBe(1);

    // Duplicate + rapid consecutive clicks must not create extra IndexedDB records
    await Promise.all([
      bookmarkBtn.click(),
      bookmarkBtn.click(),
      bookmarkBtn.click(),
    ]);
    await expect(page.locator('[data-bookmark-toast]')).toHaveText(
      DUPLICATE_TOAST_TEXT
    );
    expect(await countBookmarksInIndexedDb(page, 'Reading Notebook')).toBe(1);

    // Navigate to Chapter 2 Highlight Passage, bookmark it, and highlight it
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await panel
      .getByRole('button', { name: /Chapter 2: Wide Margins/i })
      .click();

    for (let i = 0; i < 6; i++) {
      if (
        await page
          .getByText(/TXT Chapter Two Highlight Passage/i)
          .isVisible()
          .catch(() => false)
      ) {
        break;
      }
      await page.getByRole('button', { name: 'Next page' }).first().click();
    }

    const targetPara = page.locator('p[data-para-index]', {
      hasText: 'TXT Chapter Two Highlight Passage',
    });
    await expect(targetPara).toBeVisible();

    await bookmarkBtn.click();
    expect(await countBookmarksInIndexedDb(page, 'Reading Notebook')).toBe(2);

    await targetPara.evaluate((el) => {
      const range = document.createRange();
      const textNode = el.firstChild!;
      range.setStart(textNode, 0);
      range.setEnd(textNode, 33);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    const hlPopover = page.locator('[data-highlight-popover="true"]');
    await expect(hlPopover).toBeVisible();
    await hlPopover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(targetPara.locator('mark')).toBeVisible();

    // Navigate back to Chapter 1 start and change font family, size, and column width
    await panel.getByRole('button', { name: 'Contents' }).click();
    await panel
      .getByRole('button', { name: /Chapter 1: Afternoon Desk/i })
      .click();
    await page
      .getByRole('button', { name: 'Reading theme and typography settings' })
      .click();
    await page.getByRole('button', { name: 'JetBrains Mono' }).click();
    await page.getByRole('button', { name: 'Increase font size' }).click();
    await page.getByRole('button', { name: 'Narrow' }).click();
    await page.getByRole('button', { name: 'Done' }).click();

    // Jump via Notes & Highlights page -> exact Chapter 2 passage + surrounding context + pulse
    await page.getByRole('button', { name: 'Back to book details' }).click();
    await page
      .getByRole('button', { name: /Chapter 1: Afternoon Desk/i })
      .first()
      .click();
    await expect(
      page.getByText(/TXT Chapter One Anchor Passage/i)
    ).toBeVisible();
    await expect(
      page.getByText(/TXT Chapter One Preceding Context/i)
    ).toBeVisible();
    await expect(
      page.getByText(/TXT Chapter One Following Context/i)
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toBeVisible();

    // Jump from Notes & Highlights page to saved highlight
    await page.goto('/#/notes');
    await page
      .getByRole('button', { name: /TXT Chapter Two Highlight Passage/i })
      .click();
    await expect(targetPara).toBeVisible();
    await expect(targetPara.locator('mark')).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toHaveCount(0, { timeout: 3000 });
    await expect(targetPara.locator('mark')).toBeVisible();

    // Reduced-motion mode still shows brief static indicator and cleans up cleanly
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await panel.getByRole('button', { name: 'Marks' }).click();
    await panel.locator('button', { hasText: 'Chapter 1' }).first().click();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toHaveCount(0, { timeout: 3000 });

    // Browser refresh + offline navigation verification
    await page.reload();
    await expect(page.locator('[data-reader-toolbar="top"]')).toBeVisible();
    expect(await countBookmarksInIndexedDb(page, 'Reading Notebook')).toBe(2);

    await context.setOffline(true);
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await panel.getByRole('button', { name: 'Notes' }).click();
    await panel
      .getByRole('button', { name: /TXT Chapter Two Highlight Passage/i })
      .click();
    await expect(targetPara).toBeVisible();
    await context.setOffline(false);
  });

  test('PDF: prevents duplicate page bookmarks and navigates to exact highlighted coordinates', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await importAndOpenBook(page, {
      name: 'sample-doc.pdf',
      mimeType: 'application/pdf',
      buffer: buildSamplePdfBuffer(),
    });

    await expect(
      page.locator('[data-pdf-page="1"] .textLayer span').first()
    ).toBeVisible({ timeout: 15_000 });

    const bookmarkBtn = page.getByRole('button', {
      name: 'Bookmark current location',
    });
    await bookmarkBtn.click();
    await expect(page.locator('[data-bookmark-toast]')).toHaveText(
      /Bookmark saved/
    );
    await bookmarkBtn.click();
    await expect(page.locator('[data-bookmark-toast]')).toHaveText(
      DUPLICATE_TOAST_TEXT
    );
    expect(await countBookmarksInIndexedDb(page, 'sample doc')).toBe(1);

    await page.getByRole('button', { name: 'Next page' }).first().click();
    await page.getByRole('button', { name: 'Next page' }).first().click();
    await expect(
      page.locator('[data-pdf-page="3"] .textLayer span').first()
    ).toBeVisible({ timeout: 15_000 });

    const p3TargetSpan = page
      .locator('[data-pdf-page="3"] .textLayer span')
      .filter({ hasText: 'PDF Page Three Highlight Anchor' })
      .first();
    await expect(p3TargetSpan).toBeVisible();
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

    const hlPopover = page.locator('[data-highlight-popover="true"]');
    await expect(hlPopover).toBeVisible();
    await hlPopover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(
      page.locator('[data-pdf-page="3"] [data-highlight-id]')
    ).toBeVisible();

    await bookmarkBtn.click();
    expect(await countBookmarksInIndexedDb(page, 'sample doc')).toBe(2);

    // Navigate back to Page 1 via Marks panel, then to Page 3 highlight via Notes panel
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await panel.getByRole('button', { name: 'Marks' }).click();
    await panel.getByRole('button', { name: /Page 1 of 3/i }).click();
    await expect(page.locator('[data-pdf-page="1"]')).toBeVisible();

    await panel.getByRole('button', { name: 'Notes' }).click();
    await panel
      .getByRole('button', { name: /PDF Page Three Highlight Anchor/i })
      .click();
    await expect(page.locator('[data-pdf-page="3"]')).toBeVisible();
    await expect(
      page.locator('[data-pdf-page="3"] [data-highlight-id]')
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toHaveCount(0, { timeout: 3000 });
  });

  test('EPUB: prevents duplicate CFI bookmarks and restores exact passage + highlight with pulse', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const epubBuffer = await buildSampleEpubBuffer();
    await importAndOpenBook(page, {
      name: 'quiet-harbor.epub',
      mimeType: 'application/epub+zip',
      buffer: epubBuffer,
    });

    const iframe = page.locator('iframe').first();
    await expect(iframe).toBeVisible({ timeout: 15_000 });
    const frame = page.frameLocator('iframe').first();
    await expect(frame.locator('body p').first()).toBeVisible({
      timeout: 15_000,
    });

    const bookmarkBtn = page.getByRole('button', {
      name: 'Bookmark current location',
    });
    await bookmarkBtn.click();
    await expect(page.locator('[data-bookmark-toast]')).toHaveText(
      /Bookmark saved/
    );
    await bookmarkBtn.click();
    await expect(page.locator('[data-bookmark-toast]')).toHaveText(
      DUPLICATE_TOAST_TEXT
    );
    expect(await countBookmarksInIndexedDb(page, 'E2E Quiet Harbor EPUB')).toBe(
      1
    );

    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await panel
      .getByRole('button', { name: /Chapter II: Quiet Harbor/i })
      .click();
    await expect(
      frame.locator('p', { hasText: 'EPUB Chapter Two Highlight Target' })
    ).toBeVisible({ timeout: 10_000 });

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

    const hlPopover = page.locator('[data-highlight-popover="true"]');
    await expect(hlPopover).toBeVisible({ timeout: 10_000 });
    await hlPopover.getByRole('button', { name: 'Save Highlight' }).click();

    await panel.getByRole('button', { name: /Chapter I: Morning Rain/i }).click();
    await expect(
      frame.locator('h1', { hasText: 'Chapter I: Morning Rain' })
    ).toBeVisible({ timeout: 10_000 });

    await panel.getByRole('button', { name: 'Notes' }).click();
    await panel
      .getByRole('button', { name: /EPUB Chapter Two Highlight Target/i })
      .click();

    await expect(
      frame.locator('p', { hasText: 'EPUB Chapter Two Highlight Target' })
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      frame.locator('p', { hasText: 'EPUB Chapter Two Preceding Paragraph' })
    ).toBeVisible();
    await expect(
      frame.locator('p', { hasText: 'EPUB Chapter Two Following Paragraph' })
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toBeVisible();
    await expect(
      page.locator('[data-imthereader-nav-pulse="true"]')
    ).toHaveCount(0, { timeout: 3000 });
  });
});
