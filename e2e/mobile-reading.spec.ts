import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

type BinaryPayload = Exclude<
  Parameters<Page['setInputFiles']>[1],
  string | ReadonlyArray<string> | ReadonlyArray<unknown>
>;

interface BookSummaryRow {
  id: string;
  title: string;
  progress: { percentage: number; charOffset?: number; cfi?: string; page?: number };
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
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`
  );
  const sections = Array.from({ length: chapters }, (_, idx) => ({
    id: `ch${idx + 1}`,
    href: `ch${idx + 1}.xhtml`,
    title: `Chapter ${idx + 1}`,
    body: Array.from(
      { length: 22 },
      (_, p) =>
        `<p>Mobile chapter ${idx + 1} paragraph ${p + 1}: steady font metrics across portrait, landscape orientation shifts, touch swipes, and fullscreen modes.</p>`
    ).join('\n'),
  }));
  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>${sections
      .map((s) => `<li><a href="${s.href}">${escapeXml(s.title)}</a></li>`)
      .join('')}</ol></nav></body></html>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">mob-${chapters}</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:creator>Mobile Suite</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${sections
      .map((s) => `<item id="${s.id}" href="${s.href}" media-type="application/xhtml+xml"/>`)
      .join('')}</manifest><spine>${sections
      .map((s) => `<itemref idref="${s.id}"/>`)
      .join('')}</spine></package>`
  );
  for (const s of sections) {
    zip.file(
      `OEBPS/${s.href}`,
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${escapeXml(s.title)}</title></head><body><h1>${escapeXml(s.title)}</h1>${s.body}</body></html>`
    );
  }
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
}

function buildMultiPagePdf(numPages: number): Buffer {
  const objs: string[] = [];
  const add = (b: string) => {
    objs.push(b);
    return objs.length;
  };
  const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = add('');
  const pageIds: number[] = [];
  for (let p = 1; p <= numPages; p++) {
    const ops = `BT /F1 12 Tf 1 0 0 1 72 700 Tm (${escapePdf(`Mobile PDF Page ${p}`)}) Tj 0 -24 Td (${escapePdf(`Reliable touch swipe over selectable text layer and crisp fullscreen canvas on page ${p}.`)}) Tj ET`;
    const cId = add(`<< /Length ${Buffer.byteLength(ops)} >>\nstream\n${ops}\nendstream`);
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${cId} 0 R >>`
      )
    );
  }
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${numPages} >>`;
  const catId = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const infoId = add(`<< /Title (${escapePdf('Mobile PDF Reader Test')}) >>`);
  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let cur = Buffer.byteLength(chunks[0]);
  for (let i = 0; i < objs.length; i++) {
    const e = `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
    offsets.push(cur);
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
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase('imthereader-library');
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => resolve();
    });
  });
}

async function importAndOpenBook(page: Page, payload: BinaryPayload): Promise<string> {
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="file"]').setInputFiles(payload);
  await dialog.getByRole('button', { name: 'Read now' }).first().click();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toContain('#/read/');
  return page.evaluate(() => window.location.hash.replace('#/read/', '').split('?')[0]);
}

async function readBooks(page: Page): Promise<BookSummaryRow[]> {
  return page.evaluate(
    () =>
      new Promise<BookSummaryRow[]>((resolve, reject) => {
        const req = indexedDB.open('imthereader-library', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('books', 'readonly');
          const g = tx.objectStore('books').getAll();
          g.onsuccess = () => resolve(g.result as BookSummaryRow[]);
          g.onerror = () => reject(g.error);
        };
      })
  );
}

/**
 * Dispatches realistic TouchEvents (plus simulated Android pointercancel mid-drag
 * if requested) against a target element.
 */
async function dispatchTouchSwipe(
  page: Page,
  params: {
    selector: string;
    inIframe?: boolean;
    startX: number;
    endX: number;
    startY?: number;
    endY?: number;
    simulatePointerCancel?: boolean;
  }
) {
  await page.evaluate(
    ({ selector, inIframe, startX, endX, startY = 300, endY = 304, simulatePointerCancel }) => {
      const doc = inIframe
        ? document.querySelector('iframe')?.contentDocument
        : document;
      if (!doc) throw new Error('Missing document for swipe');
      const target = doc.querySelector(selector);
      if (!target) throw new Error(`Missing target ${selector}`);

      const view = doc.defaultView ?? window;
      const makeTouch = (x: number, y: number) =>
        typeof Touch === 'function'
          ? new Touch({
              identifier: 1,
              target,
              clientX: x,
              clientY: y,
              pageX: x,
              pageY: y,
            })
          : ({ identifier: 1, target, clientX: x, clientY: y } as unknown as Touch);

      const tStart = makeTouch(startX, startY);
      const midX = Math.round((startX + endX) / 2);
      const tMid = makeTouch(midX, startY + 2);
      const tEnd = makeTouch(endX, endY);

      target.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerType: 'touch',
          isPrimary: true,
          clientX: startX,
          clientY: startY,
        })
      );
      if (typeof TouchEvent === 'function') {
        target.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            cancelable: true,
            touches: [tStart],
            targetTouches: [tStart],
            changedTouches: [tStart],
          })
        );
      }

      if (simulatePointerCancel) {
        target.dispatchEvent(
          new PointerEvent('pointercancel', {
            bubbles: true,
            pointerType: 'touch',
            isPrimary: true,
          })
        );
      } else {
        target.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            pointerType: 'touch',
            isPrimary: true,
            clientX: midX,
            clientY: startY + 2,
          })
        );
      }

      if (typeof TouchEvent === 'function') {
        target.dispatchEvent(
          new TouchEvent('touchmove', {
            bubbles: true,
            cancelable: true,
            touches: [tMid],
            targetTouches: [tMid],
            changedTouches: [tMid],
          })
        );
        target.dispatchEvent(
          new TouchEvent('touchend', {
            bubbles: true,
            cancelable: true,
            touches: [],
            targetTouches: [],
            changedTouches: [tEnd],
          })
        );
      }

      if (!simulatePointerCancel) {
        target.dispatchEvent(
          new view.PointerEvent('pointerup', {
            bubbles: true,
            pointerType: 'touch',
            isPrimary: true,
            clientX: endX,
            clientY: endY,
          })
        );
      }
    },
    params
  );
}

const MOBILE_VIEWPORTS = [
  { name: '320x568', width: 320, height: 568 },
  { name: '360x640', width: 360, height: 640 },
  { name: '360x800', width: 360, height: 800 },
  { name: '375x667', width: 375, height: 667 },
  { name: '390x844', width: 390, height: 844 },
  { name: '412x915', width: 412, height: 915 },
];

test.use({ hasTouch: true, isMobile: true });

test.describe('Mobile Reading Experience — Swipes, Fullscreen & Typography', () => {
  test.setTimeout(40_000);

  test('TXT: TouchEvent swipe (incl. pointercancel recovery), rapid swipes, fullscreen & typography stability across mobile viewports', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const longTxt =
      'Chapter 1: Mobile Horizon\n\n' +
      Array.from(
        { length: 70 },
        (_, i) =>
          `Paragraph ${i + 1}: Touch swipes must turn pages reliably even when Android fires pointercancel on diagonal thumb motion, while fullscreen toggles preserve font size and exact passage offsets.`
      ).join('\n\n');

    const bookId = await importAndOpenBook(page, {
      name: 'mobile-study.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(longTxt, 'utf8'),
    });

    await expect(page.getByText(/1\/(?:[2-9]\d*|\d{2,})/).first()).toBeVisible({
      timeout: 15_000,
    });

    // Apply custom typography (22px font size, 1.9 line-height)
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    const increaseFont = page.getByRole('button', { name: 'Increase font size' });
    await increaseFont.click();
    await increaseFont.click();
    await increaseFont.click();
    await page.keyboard.press('Escape');

    const beforeMetrics = await page.evaluate(() => {
      const p = document.querySelector('[data-para-index]') as HTMLElement | null;
      const cs = p ? window.getComputedStyle(p) : null;
      return {
        fontSize: cs?.fontSize,
        lineHeight: cs?.lineHeight,
        footer: document.querySelector('footer')?.textContent ?? '',
      };
    });

    // TouchEvent swipe left with simulated pointercancel recovery -> Page 2
    await dispatchTouchSwipe(page, {
      selector: '[data-para-index]',
      startX: 300,
      endX: 140,
      simulatePointerCancel: true,
    });
    await expect(page.getByText(/2\/\d+/).first()).toBeVisible();

    // Quick consecutive forward swipes -> Page 4
    await dispatchTouchSwipe(page, {
      selector: '[data-para-index]',
      startX: 290,
      endX: 150,
    });
    await dispatchTouchSwipe(page, {
      selector: '[data-para-index]',
      startX: 290,
      endX: 150,
    });
    await expect(page.getByText(/4\/\d+/).first()).toBeVisible();

    // Enter fullscreen, toggle repeated times, verify typography & position integrity
    const charOffsetPage4 = await page.evaluate(() => {
      const p = document.querySelector('[data-para-index]') as HTMLElement | null;
      return Number(p?.dataset.paraStart ?? '0') + Number(p?.dataset.sliceStart ?? '0');
    });

    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await expect(page.locator('[data-immersive="true"]')).toBeVisible();

    // Wait for post-fullscreen relayout settle
    await page.waitForTimeout(260);
    const fsMetrics = await page.evaluate(() => {
      const p = document.querySelector('[data-para-index]') as HTMLElement | null;
      const cs = p ? window.getComputedStyle(p) : null;
      const shell = document.querySelector('.reader-shell') as HTMLElement | null;
      const shellRect = shell?.getBoundingClientRect();
      return {
        fontSize: cs?.fontSize,
        lineHeight: cs?.lineHeight,
        textAdjust: cs?.webkitTextSizeAdjust || (cs as CSSStyleDeclaration & { textSizeAdjust?: string })?.textSizeAdjust,
        shellHeight: shellRect?.height ?? 0,
        innerHeight: window.innerHeight,
        charOffset: Number(p?.dataset.paraStart ?? '0') + Number(p?.dataset.sliceStart ?? '0'),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });

    expect(fsMetrics.fontSize).toBe(beforeMetrics.fontSize);
    expect(fsMetrics.lineHeight).toBe(beforeMetrics.lineHeight);
    expect(fsMetrics.overflowX).toBe(false);
    expect(Math.abs(fsMetrics.shellHeight - fsMetrics.innerHeight)).toBeLessThanOrEqual(2);
    expect(Math.abs(fsMetrics.charOffset - charOffsetPage4)).toBeLessThan(600);

    // Tap to reveal toolbar in fullscreen, exit fullscreen cleanly
    await page.keyboard.press('t');
    await page.getByRole('button', { name: 'Exit immersive fullscreen' }).click();
    await expect(page.locator('[data-immersive="false"]')).toBeVisible();

    // Landscape orientation + every portrait mobile size: zero horizontal overflow & font unchanged
    for (const vp of [...MOBILE_VIEWPORTS, { name: '667x375', width: 667, height: 375 }]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(160);
      const check = await page.evaluate(() => {
        const p = document.querySelector('[data-para-index]') as HTMLElement | null;
        return {
          fontSize: p ? window.getComputedStyle(p).fontSize : null,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      expect(check.fontSize, `font at ${vp.name}`).toBe(beforeMetrics.fontSize);
      expect(check.overflowX, `overflow at ${vp.name}`).toBe(false);
    }

    // Typography & progress survive offline reload
    await page.waitForTimeout(350);
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator('[data-para-index]').first()).toBeVisible({ timeout: 15_000 });
    const reloadedFontSize = await page.evaluate(() => {
      const p = document.querySelector('[data-para-index]') as HTMLElement | null;
      return p ? window.getComputedStyle(p).fontSize : null;
    });
    expect(reloadedFontSize).toBe(beforeMetrics.fontSize);
    const books = await readBooks(page);
    expect(books.find((b) => b.id === bookId)?.progress.percentage ?? 0).toBeGreaterThan(1);
    await page.context().setOffline(false);
  });

  test('PDF: Touch swipe directly over selectable .textLayer canvas turns pages cleanly and preserves fullscreen layout', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    await importAndOpenBook(page, {
      name: 'mobile-pdf.pdf',
      mimeType: 'application/pdf',
      buffer: buildMultiPagePdf(5),
    });

    await expect(page.getByText('Page 1 of 5').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const tl = document.querySelector('.textLayer span');
      const canvas = document.querySelector('canvas');
      return Boolean(canvas && canvas.width > 0 && tl);
    });

    // Swipe directly starting on the PDF .textLayer (previously blocked by .textLayer.selecting!)
    await dispatchTouchSwipe(page, {
      selector: '.textLayer',
      startX: 300,
      endX: 120,
      simulatePointerCancel: true,
    });
    await expect(page.getByText('Page 2 of 5').first()).toBeVisible();

    // Swipe right back to Page 1
    await dispatchTouchSwipe(page, {
      selector: '.textLayer',
      startX: 120,
      endX: 290,
    });
    await expect(page.getByText('Page 1 of 5').first()).toBeVisible();

    // Toggle fullscreen repeatedly without canvas breaking or overflowing viewport
    for (let i = 0; i < 2; i++) {
      await page.getByRole('button', { name: 'Fullscreen mode' }).click();
      await expect(page.locator('[data-immersive="true"]')).toBeVisible();
      await page.waitForTimeout(150);
      const fsOk = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        const wrapper = document.querySelector('[data-pdf-page="1"]') as HTMLElement | null;
        return Boolean(
          c &&
            c.width > 0 &&
            wrapper &&
            wrapper.getBoundingClientRect().width <= window.innerWidth
        );
      });
      expect(fsOk).toBe(true);
      await page.keyboard.press('t');
      await page.getByRole('button', { name: 'Exit immersive fullscreen' }).click();
      await expect(page.locator('[data-immersive="false"]')).toBeVisible();
    }
  });

  test('EPUB: Iframe TouchEvent swipe works with pan-y/text-size-adjust and preserves typography across fullscreen & rotation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const buf = await buildEpubBuffer('Mobile EPUB Specimen', 3);
    const epubBookId = await importAndOpenBook(page, {
      name: 'mobile-epub.epub',
      mimeType: 'application/epub+zip',
      buffer: buf,
    });

    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(350);

    // Check EPUB iframe enforces touch-action: pan-y & text-size-adjust: 100%
    const initialIframeMeta = await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      const doc = iframe?.contentDocument;
      const p = doc?.querySelector('p');
      const htmlCs = doc?.documentElement ? window.getComputedStyle(doc.documentElement) : null;
      const pCs = p ? window.getComputedStyle(p) : null;
      return {
        touchAction: htmlCs?.touchAction,
        fontSize: pCs?.fontSize,
        lineHeight: pCs?.lineHeight,
      };
    });
    expect(initialIframeMeta.touchAction).toContain('pan-y');

    const cfiBeforeSwipe = (await readBooks(page)).find((b) => b.id === epubBookId)?.progress.cfi;

    // Touch swipe inside EPUB iframe with pointercancel recovery -> Page turns forward
    await dispatchTouchSwipe(page, {
      selector: 'p',
      inIframe: true,
      startX: 310,
      endX: 120,
      simulatePointerCancel: true,
    });
    await expect(page.locator('[data-page-turn="next"]')).toBeVisible();
    await page.waitForTimeout(350);
    const cfiAfterSwipe = (await readBooks(page)).find((b) => b.id === epubBookId)?.progress.cfi;
    expect(cfiAfterSwipe).toBeTruthy();
    expect(cfiAfterSwipe).not.toBe(cfiBeforeSwipe);

    // Enter fullscreen in portrait, exit cleanly, rotate to landscape & re-enter fullscreen
    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await expect(page.locator('[data-immersive="true"]')).toBeVisible();
    await page.waitForTimeout(250);
    await page.keyboard.press('t');
    await page.getByRole('button', { name: 'Exit immersive fullscreen' }).click();
    await expect(page.locator('[data-immersive="false"]')).toBeVisible();

    // Rotate to landscape, test fullscreen + exit cleanly, then restore portrait
    await page.setViewportSize({ width: 667, height: 375 });
    await page.waitForTimeout(350);
    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await expect(page.locator('[data-immersive="true"]')).toBeVisible();
    await page.waitForTimeout(250);
    await page.keyboard.press('t');
    await page.getByRole('button', { name: 'Exit immersive fullscreen' }).click();
    await expect(page.locator('[data-immersive="false"]')).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);

    const postFsIframeMeta = await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      const epubContainer = document.querySelector('.epub-container');
      const p = iframe?.contentDocument?.querySelector('p');
      const pCs = p ? window.getComputedStyle(p) : null;
      return {
        fontSize: pCs?.fontSize,
        lineHeight: pCs?.lineHeight,
        iframeWidth: iframe ? iframe.getBoundingClientRect().width : 0,
        iframeHeight: iframe ? iframe.getBoundingClientRect().height : 0,
        containerRight: epubContainer ? epubContainer.getBoundingClientRect().right : 0,
        innerWidth: window.innerWidth,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });

    expect(postFsIframeMeta.fontSize).toBe(initialIframeMeta.fontSize);
    expect(postFsIframeMeta.lineHeight).toBe(initialIframeMeta.lineHeight);
    expect(postFsIframeMeta.iframeWidth).toBeGreaterThan(250);
    expect(postFsIframeMeta.iframeHeight).toBeGreaterThan(300);
    expect(postFsIframeMeta.containerRight).toBeLessThanOrEqual(postFsIframeMeta.innerWidth + 2);
    expect(postFsIframeMeta.overflowX).toBe(false);

    // Switch back to book details / library, import a second book, and verify fresh swipes work
    await page.getByRole('button', { name: 'Back to book details' }).click();
    await page.getByRole('button', { name: /Import/i }).first().click().catch(async () => {
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByRole('button', { name: /Import/i }).first().click();
    });
    const dialog = page.getByRole('dialog');
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'switch-book.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(
        'Chapter 1: Switched Edition\n\n' +
          Array.from({ length: 45 }, (_, i) => `Line ${i + 1} in second book.`).join('\n\n'),
        'utf8'
      ),
    });
    await dialog.getByRole('button', { name: 'Read now' }).first().click();
    await expect(page.getByText(/1\/(?:[2-9]\d*|\d{2,})/).first()).toBeVisible({ timeout: 15_000 });
    await dispatchTouchSwipe(page, { selector: '[data-para-index]', startX: 300, endX: 140 });
    await expect(page.getByText(/2\/\d+/).first()).toBeVisible();
  });
});
