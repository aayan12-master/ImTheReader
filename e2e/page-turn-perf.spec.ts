import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

interface IndexedBookRecord {
  id: string;
  title: string;
  progress: { percentage: number; page?: number; cfi?: string };
}

function escapeXml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapePdf(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

async function buildEpubBuffer(title: string, chapters = 3): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );

  const sections = Array.from({ length: chapters }, (_, idx) => ({
    id: `c${idx + 1}`,
    href: `c${idx + 1}.xhtml`,
    title: `Chapter ${idx + 1}`,
    body: `<h1>Chapter ${idx + 1}</h1><p>${Array.from(
      { length: 140 },
      (_, k) => `Sentence ${k + 1} of chapter ${idx + 1} evaluates smooth pagination.`
    ).join(' ')}</p>`,
  }));

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="b"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="b">urn:uuid:pt-epub</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:creator>Editorial Press</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>${sections
      .map((s) => `<item id="${s.id}" href="${s.href}" media-type="application/xhtml+xml"/>`)
      .join('')}</manifest><spine toc="ncx">${sections
      .map((s) => `<itemref idref="${s.id}"/>`)
      .join('')}</spine></package>`
  );
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="b"/></head><docTitle><text>${escapeXml(title)}</text></docTitle><navMap>${sections
      .map(
        (s, i) =>
          `<navPoint id="n${i + 1}" playOrder="${i + 1}"><navLabel><text>${s.title}</text></navLabel><content src="${s.href}"/></navPoint>`
      )
      .join('')}</navMap></ncx>`
  );

  for (const s of sections) {
    zip.file(
      `OEBPS/${s.href}`,
      `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${s.title}</title></head><body>${s.body}</body></html>`
    );
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildMultiPagePdf(numPages: number, title = 'Page Turn PDF'): Buffer {
  const objs: string[] = [];
  const add = (b: string) => {
    objs.push(b);
    return objs.length;
  };
  const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = add('');
  const pageIds: number[] = [];

  for (let p = 1; p <= numPages; p++) {
    const ops = `BT /F1 12 Tf 1 0 0 1 72 700 Tm (${escapePdf(`PDF Page ${p} Heading`)}) Tj 0 -24 Td (${escapePdf(`Body copy on page ${p} confirming crisp single-page transition and selection.`)}) Tj ET`;
    const cId = add(`<< /Length ${Buffer.byteLength(ops)} >>\nstream\n${ops}\nendstream`);
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${cId} 0 R >>`
      )
    );
  }
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const catId = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const infoId = add(`<< /Title (${escapePdf(title)}) >>`);

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let cur = Buffer.byteLength(chunks[0]);
  for (let i = 0; i < objs.length; i++) {
    offsets.push(cur);
    const e = `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
    chunks.push(e);
    cur += Buffer.byteLength(e);
  }
  const xref = cur;
  chunks.push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= objs.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(
    `trailer\n<< /Size ${objs.length + 1} /Root ${catId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`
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

async function importAndOpenFirstBook(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer }
): Promise<string> {
  await page.getByRole('button', { name: 'Import Book' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readBtn = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readBtn).toBeVisible({ timeout: 20_000 });
  await readBtn.click();
  await expect(dialog).toBeHidden();
  await page.waitForURL(/#\/read\/book-/);
  const hash = await page.evaluate(() => window.location.hash);
  return hash.replace(/^#\/read\//, '').split('?')[0];
}

async function readBooks(page: Page): Promise<IndexedBookRecord[]> {
  return page.evaluate(async () => {
    return new Promise<IndexedBookRecord[]>((resolve, reject) => {
      const req = indexedDB.open('imthereader-library', 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('books', 'readonly');
        const g = tx.objectStore('books').getAll();
        g.onsuccess = () => {
          db.close();
          resolve((g.result as IndexedBookRecord[]) ?? []);
        };
        g.onerror = () => {
          db.close();
          reject(g.error);
        };
      };
    });
  });
}

test.describe('Smooth Page-Turn Animations, Swipes & Perf Regressions', () => {
  test.setTimeout(90_000);

  test('TXT paginated supports buttons, keyboard, touch swipes, rapid turns, mode switching, highlight safety, resize, and reduced motion', async ({
    page,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const longTxt =
      'Chapter 1: Page Turn Study\n\n' +
      Array.from(
        { length: 90 },
        (_, i) =>
          `Paragraph ${i + 1} evaluates clean page turn transitions, theme switching, resize stability, and offline progress.`
      ).join('\n\n');

    const bookId = await importAndOpenFirstBook(page, {
      name: 'page-turn-study.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(longTxt, 'utf8'),
    });

    await expect(page.getByText(/1\/(?:[2-9]\d*|\d{2,})/).first()).toBeVisible({ timeout: 15_000 });

    // 1. Next button triggers smooth forward page-turn transition and clears after settling
    await page.getByRole('button', { name: 'Next page' }).last().click();
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();
    await expect(page.locator('.imthereader-page-crease-next')).toBeVisible();
    await expect(page.getByText(/2\/\d+/).first()).toBeVisible();
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // 2. Prev keyboard shortcut triggers backward transition
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('[data-page-turn="prev"]')).toBeVisible();
    await expect(page.getByText(/1\/\d+/).first()).toBeVisible();

    // 3. Rapid repeated inputs advance cleanly without broken or lingering animation locks
    await page.keyboard.press('PageDown');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText(/4\/\d+/).first()).toBeVisible();
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // 4. Touch swipe left/right works on mobile viewport, while active selection cancels swipe
    await page.setViewportSize({ width: 375, height: 667 });
    await page.waitForTimeout(160);
    await expect(page.locator('[data-page-turn]')).toHaveCount(0);
    await page.evaluate(() => {
      const target = document.querySelector('[data-para-index]')?.parentElement?.parentElement;
      if (!target) return;
      target.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 290,
          clientY: 320,
        })
      );
      target.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 160,
          clientY: 324,
        })
      );
    });
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();

    // Select text and verify horizontal swipe does NOT accidentally turn page
    const labelBeforeBlockedSwipe = await page.locator('footer').textContent();
    await page.evaluate(() => {
      const p = document.querySelector('[data-para-index]');
      if (!p || !p.firstChild) return;
      const range = document.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, 18);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const target = p.parentElement?.parentElement;
      target?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 280,
          clientY: 320,
        })
      );
      target?.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 140,
          clientY: 320,
        })
      );
    });
    expect(await page.locator('footer').textContent()).toBe(labelBeforeBlockedSwipe);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // 5. Open & close Reader Panel while navigating + switch theme/font size smoothly
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await expect(page.locator('[data-reader-panel]')).toBeVisible();
    await page.getByRole('button', { name: 'Close reader panel' }).click();

    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: /Sepia/i }).click();
    await page.getByRole('button', { name: 'Continuous Scroll' }).click();
    await page.keyboard.press('Escape');

    // In scrolled mode, no page-turn animation should fire
    await expect(page.locator('[data-page-turn]')).toHaveCount(0);

    // Switch back to Paginated, resize viewport, and test reduced-motion suppresses transition
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: 'Paginated Pages' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByText(/\/(?:[2-9]\d*|\d{2,})/).first()).toBeVisible({ timeout: 15_000 });

    // Enable reduced motion attribute -> turns must stay instant without data-page-turn
    await page.evaluate(() => {
      document.documentElement.dataset.reducedMotion = 'true';
    });
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-page-turn]')).toHaveCount(0);

    // Verify reading progress persisted cleanly across reload (wait for 220ms debounced IDB write to settle)
    await page.evaluate(() => {
      document.documentElement.dataset.reducedMotion = 'false';
    });
    await page.waitForTimeout(450);
    await expect
      .poll(async () => (await readBooks(page)).find((b) => b.id === bookId)?.progress.percentage ?? 0)
      .toBeGreaterThan(1);
    const savedBeforeReload = (await readBooks(page)).find((b) => b.id === bookId);
    await page.reload();
    await expect(page.getByText(/\/(?:[2-9]\d*|\d{2,})/).first()).toBeVisible({ timeout: 15_000 });
    const afterReload = (await readBooks(page)).find((b) => b.id === bookId);
    expect(afterReload?.progress.percentage).toBe(savedBeforeReload?.progress.percentage);
  });

  test('PDF single-page triggers calm page-turn animation on buttons/keys/touch-swipe and skips in continuous scroll', async ({
    page,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    await importAndOpenFirstBook(page, {
      name: 'multi-turn.pdf',
      mimeType: 'application/pdf',
      buffer: buildMultiPagePdf(5),
    });

    await expect(page.getByText('Page 1 of 5').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const c = document.querySelector('canvas');
      return c && c.width > 0;
    });

    // Forward & backward transitions in single-page mode
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();
    await expect(page.getByText('Page 2 of 5').first()).toBeVisible();

    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('[data-page-turn="prev"]')).toBeVisible();
    await expect(page.getByText('Page 1 of 5').first()).toBeVisible();

    // Mobile touch swipe left in unzoomed single-page PDF turns page forward
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });
    await page.evaluate(() => {
      const scroller = document.querySelector('canvas')?.closest('.calm-scroll');
      if (!scroller) return;
      scroller.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 280,
          clientY: 360,
        })
      );
      scroller.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 140,
          clientY: 360,
        })
      );
    });
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();
    await expect(page.getByText('Page 2 of 5').first()).toBeVisible();

    // Switch to Continuous Scroll: scrolling never triggers page-turn flip
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: 'Continuous Scroll' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-page-turn]')).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
    ).toBe(true);
  });

  test('EPUB paginated triggers page-turn animation on buttons, iframe keyboard arrows, and touch swipe without breaking scrolled mode', async ({
    page,
  }) => {
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const buf = await buildEpubBuffer('EPUB Page Turn Test', 3);
    await importAndOpenFirstBook(page, {
      name: 'epub-turn.epub',
      mimeType: 'application/epub+zip',
      buffer: buf,
    });

    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(250);

    // Button next turn -> triggers [data-page-turn="next"]
    await page.getByRole('button', { name: 'Next page' }).last().click();
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // Iframe keyboard ArrowLeft -> triggers [data-page-turn="prev"]
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      iframe?.contentDocument?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })
      );
    });
    await expect(page.locator('[data-page-turn="prev"]')).toBeVisible();
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // Iframe horizontal touch swipe left -> next page
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      const doc = iframe?.contentDocument;
      if (!doc || !doc.body) return;
      doc.body.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 300,
          clientY: 220,
        })
      );
      doc.body.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'touch',
          clientX: 160,
          clientY: 222,
        })
      );
    });
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();

    // Switch to Continuous Scroll: no page-turn animation fires
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: 'Continuous Scroll' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-page-turn]')).toHaveCount(0);
  });
});
