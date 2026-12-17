import { test, expect, type Page } from 'playwright/test';
import JSZip from 'jszip';

const SCREENSHOT_DIR =
  '/home/xlr8/.gemini/antigravity/brain/21781b0f-e4af-4d7c-bb9f-b92b26549709/screenshots';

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

  const paras = Array.from({ length: 10 }, (_, i) =>
    `<p>Responsive EPUB paragraph ${i + 1}: generous mobile line spacing and balanced reading margins keep long chapters restful on small smartphones and tablets alike.</p>`
  ).join('\n');

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter I: Mobile Margins</title></head>
  <body>
    <h1>Chapter I: Mobile Margins</h1>
    ${paras}
  </body>
</html>`
  );
  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Contents</title></head>
  <body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter I: Mobile Margins</a></li></ol></nav></body>
</html>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">imthereader-responsive-epub</dc:identifier>
    <dc:title>Responsive Harbor Chronicles With An Extraordinarily Long Edition Title</dc:title>
    <dc:creator>Editorial Mobile Author</dc:creator>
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

function buildSamplePdfBuffer(): BinaryPayload['buffer'] {
  const Buf = getNodeBuffer();
  const escapePdfStr = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const pagesText = [
    [
      'PDF Page One Responsive Specimen',
      'Clean typography and proportional scaling on narrow viewports.',
    ],
    [
      'PDF Page Two Responsive Specimen',
      'Continuous scrolling and zooming work reliably across mobile devices.',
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
      .map((line, idx) => `BT /F1 14 Tf 72 ${700 - idx * 110} Td (${escapePdfStr(line)}) Tj ET`)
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

function buildSampleTxtBuffer(): BinaryPayload['buffer'] {
  const ch1 = Array.from({ length: 12 }, (_, i) =>
    i === 3
      ? 'Responsive TXT Highlight Passage: golden afternoon light settles calmly across the oak reading desk without touching viewport edges.'
      : `Chapter one paragraph ${i + 1}: clear mobile measure and thoughtful margins keep every paragraph legible even on legacy 320px displays.`
  ).join('\n\n');
  const ch2 = Array.from({ length: 10 }, (_, i) =>
    `Chapter two paragraph ${i + 1}: smooth chapter navigation works reliably across portrait and landscape phone orientations.`
  ).join('\n\n');
  return getNodeBuffer().from(
    `# Responsive Reading Handbook\n\nChapter 1: Mobile Comfort\n\n${ch1}\n\nChapter 2: Landscape Clarity\n\n${ch2}\n`,
    'utf8'
  );
}

async function importViaUi(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] }
) {
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  await expect(dialog.getByRole('button', { name: 'Read now' }).first()).toBeVisible({
    timeout: 20_000,
  });
  await dialog.getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Verifies zero horizontal document overflow AND ensures visible interactive elements
 * stay inside the viewport horizontally (catching clipped right-side controls).
 */
async function assertNoLayoutOverflowOrClippedControls(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const docOverflow = document.documentElement.scrollWidth - vw;
    const scrollContainer = document.querySelector<HTMLElement>('[data-app-scroll-container]');
    const containerOverflow = scrollContainer
      ? scrollContainer.scrollWidth - scrollContainer.clientWidth
      : 0;

    const clippedControls: string[] = [];
    const controls = document.querySelectorAll<HTMLElement>(
      'button:not([inert]), a[href], select, input:not([type="file"]):not(.sr-only), textarea, [role="button"]'
    );
    controls.forEach((el) => {
      if (el.closest('[inert]')) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return;
      if (rect.right > vw + 2 || rect.left < -2) {
        clippedControls.push(
          `${el.tagName}(${el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 24) || 'unnamed'}) rect=[${Math.round(rect.left)},${Math.round(rect.right)}] vw=${vw}`
        );
      }
    });

    // Check Reader Panel bounds if open
    let panelOutOfBounds = false;
    const panel = document.querySelector<HTMLElement>('[data-reader-panel]');
    if (panel && !panel.hasAttribute('inert')) {
      const pr = panel.getBoundingClientRect();
      if (pr.width > 0 && (pr.right > vw + 2 || pr.left < -2 || pr.bottom > vh + 2 || pr.top < -2)) {
        panelOutOfBounds = true;
      }
    }

    return {
      docOverflow,
      containerOverflow,
      clippedControls,
      panelOutOfBounds,
    };
  });

  expect(metrics.docOverflow, `${contextLabel}: document scrollWidth overflowed`).toBeLessThanOrEqual(1);
  expect(metrics.containerOverflow, `${contextLabel}: app scroll container overflowed`).toBeLessThanOrEqual(1);
  expect(metrics.clippedControls, `${contextLabel}: clipped interactive controls`).toEqual([]);
  expect(metrics.panelOutOfBounds, `${contextLabel}: open reader panel exceeded viewport`).toBe(false);
}

async function captureSettledScreenshot(page: Page, name: string) {
  await page.waitForTimeout(220);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}` });
}

test.describe('ImTheReader — Complete Mobile-First Responsive & Touch QA', () => {
  test('renders all pages cleanly with zero overflow or clipped controls across all phone, tablet, landscape, and desktop viewports + captures visual QA screenshots', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      acceptDownloads: true,
    });
    const page = await ctx.newPage();

    const epubBuf = await buildSampleEpubBuffer();
    const pdfBuf = buildSamplePdfBuffer();
    const txtBuf = buildSampleTxtBuffer();

    await page.goto('/#/');
    await importViaUi(page, {
      name: 'responsive-handbook.txt',
      mimeType: 'text/plain',
      buffer: txtBuf,
    });
    await importViaUi(page, {
      name: 'responsive-specimen.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuf,
    });
    await importViaUi(page, {
      name: 'responsive-harbor.epub',
      mimeType: 'application/epub+zip',
      buffer: epubBuf,
    });

    // Add a TXT highlight + bookmark so Home, Library, Notes, Stats, and Reader Panel have rich data
    await page.goto('/#/library');
    await page.getByText('Responsive Reading Handbook').first().click();
    await page.getByRole('button', { name: /Start Reading|Continue Reading/i }).click();
    await expect(page.locator('[data-reader-toolbar="top"]')).toBeVisible();
    await expect(
      page.locator('[data-reader-stage] p[data-para-index]').first()
    ).toBeVisible();

    const targetPara = page.locator('p[data-para-index]', {
      hasText: 'Responsive TXT Highlight Passage',
    });
    for (let i = 0; i < 4; i++) {
      if (await targetPara.isVisible().catch(() => false)) break;
      await page.getByRole('button', { name: 'Next page' }).last().click();
    }
    await expect(targetPara).toBeVisible();
    await page.getByRole('button', { name: 'Bookmark current location' }).click();
    await targetPara.evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild!, 0);
      range.setEnd(el.firstChild!, 32);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const hlPopover = page.locator('[data-highlight-popover="true"]');
    await expect(hlPopover).toBeVisible();
    await hlPopover.getByRole('button', { name: 'Add note' }).click();
    await hlPopover.locator('textarea').fill('Verified mobile note margin wrap across narrow phones.');
    await hlPopover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(targetPara.locator('mark')).toBeVisible();

    const viewports = [
      { name: 'legacy-320x568', width: 320, height: 568 },
      { name: 'small-android-360x640', width: 360, height: 640 },
      { name: 'iphone6-375x667', width: 375, height: 667 },
      { name: 'galaxy-a05-360x800', width: 360, height: 800 },
      { name: 'standard-mobile-390x844', width: 390, height: 844 },
      { name: 'large-mobile-412x915', width: 412, height: 915 },
      { name: 'mobile-landscape-667x375', width: 667, height: 375 },
      { name: 'tablet-portrait-768x1024', width: 768, height: 1024 },
      { name: 'desktop-1024x768', width: 1024, height: 768 },
      { name: 'desktop-1366x768', width: 1366, height: 768 },
      { name: 'desktop-1440x900', width: 1440, height: 900 },
      { name: 'desktop-1920x1080', width: 1920, height: 1080 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });

      // 1. Home
      await page.goto('/#/');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Home`);
      if (['iphone6-375x667', 'galaxy-a05-360x800', 'standard-mobile-390x844'].includes(vp.name)) {
        await captureSettledScreenshot(page, `${vp.name}-home.png`);
      }
      if (vp.name === 'iphone6-375x667') {
        const ctaBox = await page.getByRole('button', { name: /Continue Reading|Start Reading/i }).first().boundingBox();
        expect(ctaBox).not.toBeNull();
        expect(ctaBox!.y + ctaBox!.height).toBeLessThanOrEqual(667 - 60);
      }

      // 2. My Library (Grid + List)
      await page.goto('/#/library');
      await expect(page.getByRole('heading', { name: 'My Library' })).toBeVisible();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Library Grid`);
      if (['iphone6-375x667', 'galaxy-a05-360x800', 'standard-mobile-390x844'].includes(vp.name)) {
        await captureSettledScreenshot(page, `${vp.name}-library.png`);
      }
      await page.getByRole('button', { name: 'List view' }).click();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Library List`);
      await page.getByRole('button', { name: 'Grid view' }).click();

      // 3. Notes & Highlights
      await page.goto('/#/notes');
      await expect(page.getByRole('heading', { name: 'Notes & Highlights' })).toBeVisible();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Notes`);
      if (['legacy-320x568', 'small-android-360x640', 'standard-mobile-390x844'].includes(vp.name)) {
        await captureSettledScreenshot(page, `${vp.name}-notes.png`);
      }

      // 4. Reading Statistics
      await page.goto('/#/stats');
      await expect(page.getByRole('heading', { name: 'Reading Statistics' })).toBeVisible();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Stats`);
      if (vp.name === 'standard-mobile-390x844') {
        await captureSettledScreenshot(page, `${vp.name}-stats.png`);
      }

      // 5. Settings & Backup/Restore
      await page.goto('/#/settings');
      await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Settings`);
      if (['small-android-360x640', 'standard-mobile-390x844', 'large-mobile-412x915', 'mobile-landscape-667x375'].includes(vp.name)) {
        await captureSettledScreenshot(page, `${vp.name}-settings.png`);
      }
    }

    // 6. Test Readers (TXT, PDF, EPUB) + Reader Panel across primary mobile + landscape viewports
    const readerViewports = [
      { name: 'legacy-320x568', width: 320, height: 568 },
      { name: 'small-android-360x640', width: 360, height: 640 },
      { name: 'iphone6-375x667', width: 375, height: 667 },
      { name: 'galaxy-a05-360x800', width: 360, height: 800 },
      { name: 'standard-mobile-390x844', width: 390, height: 844 },
      { name: 'large-mobile-412x915', width: 412, height: 915 },
      { name: 'mobile-landscape-667x375', width: 667, height: 375 },
      { name: 'tablet-portrait-768x1024', width: 768, height: 1024 },
    ];

    const snap = await page.evaluate(async () => {
      return await new Promise<Array<{ id: string; format: string }>>((resolve) => {
        const req = indexedDB.open('imthereader-library', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('books', 'readonly');
          const bReq = tx.objectStore('books').getAll();
          tx.oncomplete = () => resolve(bReq.result);
        };
      });
    });
    const txtId = snap.find((b) => b.format === 'txt')!.id;
    const pdfId = snap.find((b) => b.format === 'pdf')!.id;
    const epubId = snap.find((b) => b.format === 'epub')!.id;

    // TXT Reader + Reader Panel across viewports
    await page.goto(`/#/read/${txtId}`);
    await expect(
      page.locator('[data-reader-stage] p[data-para-index]').first()
    ).toBeVisible();
    for (let i = 0; i < 5; i++) {
      if (
        await page
          .locator('[data-reader-stage] p[data-para-index]', {
            hasText: 'Responsive TXT Highlight Passage',
          })
          .isVisible()
          .catch(() => false)
      ) {
        break;
      }
      await page.getByRole('button', { name: 'Next page' }).last().click();
    }
    await expect(
      page.locator('[data-reader-stage] p[data-para-index]', {
        hasText: 'Responsive TXT Highlight Passage',
      })
    ).toBeVisible();
    for (const vp of readerViewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} TXT Reader`);
      if (['legacy-320x568', 'iphone6-375x667', 'galaxy-a05-360x800', 'standard-mobile-390x844', 'large-mobile-412x915', 'mobile-landscape-667x375'].includes(vp.name)) {
        await captureSettledScreenshot(page, `${vp.name}-reader-txt.png`);
      }
      await page.getByRole('button', { name: 'Table of contents' }).click();
      const panel = page.locator('[data-reader-panel]');
      await expect(panel).toBeVisible();
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} Reader Panel`);
      if (vp.name === 'galaxy-a05-360x800') {
        await captureSettledScreenshot(page, `${vp.name}-reader-panel.png`);
      }
      await panel.getByRole('button', { name: 'Close reader panel' }).click();
      await expect(panel).toBeHidden();
    }

    // PDF Reader proportions & zero cropping at 320px, 375px, 360x800, 667x375
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/#/read/${pdfId}`);
    await expect(page.locator('[data-pdf-page="1"] canvas')).toBeVisible({ timeout: 15_000 });
    for (const vp of [
      { name: 'legacy-320x568', width: 320, height: 568 },
      { name: 'iphone6-375x667', width: 375, height: 667 },
      { name: 'galaxy-a05-360x800', width: 360, height: 800 },
      { name: 'mobile-landscape-667x375', width: 667, height: 375 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(150);
      await assertNoLayoutOverflowOrClippedControls(page, `${vp.name} PDF Reader`);
      const pdfBox = await page.locator('[data-pdf-page="1"]').boundingBox();
      expect(pdfBox).not.toBeNull();
      expect(pdfBox!.width).toBeLessThanOrEqual(vp.width);
      // Preserve portrait Letter/A4 aspect ratio (> 1.15)
      expect(pdfBox!.height / pdfBox!.width).toBeGreaterThan(1.15);
    }

    // EPUB Reader across mobile & rotated viewports + offline interactions
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto(`/#/read/${epubId}`);
    const frame = page.frameLocator('iframe').first();
    await expect(frame.locator('body p').first()).toBeVisible({ timeout: 15_000 });
    await assertNoLayoutOverflowOrClippedControls(page, 'iphone6-375x667 EPUB Reader');

    // Rotate 375x667 -> 667x375 -> 375x667
    await page.setViewportSize({ width: 667, height: 375 });
    await expect(frame.locator('body p').first()).toBeVisible({ timeout: 10_000 });
    await assertNoLayoutOverflowOrClippedControls(page, 'mobile-landscape-667x375 EPUB Reader');
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(frame.locator('body p').first()).toBeVisible({ timeout: 10_000 });
    await assertNoLayoutOverflowOrClippedControls(page, 'legacy-320x568 EPUB Reader');

    await ctx.close();
  });

  test('supports touch navigation, More sheet, Reading Environment sheet, virtual keyboard HighlightPopover clearance, and offline mobile usage', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 360, height: 640 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();

    await page.goto('/#/');
    await importViaUi(page, {
      name: 'touch-qa.txt',
      mimeType: 'text/plain',
      buffer: buildSampleTxtBuffer(),
    });

    // 1. Mobile Bottom Nav + "More" sheet
    await page.getByRole('button', { name: 'More' }).click();
    await expect(page.getByText('More in ImTheReader')).toBeVisible();
    await page.getByRole('button', { name: 'Settings & Reading Themes' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();

    // 2. Test Import Modal fits cleanly in landscape 667x375
    await page.setViewportSize({ width: 667, height: 375 });
    await page.getByRole('button', { name: /Import/i }).first().click();
    const importDialog = page.getByRole('dialog', { name: 'Import Books' });
    await expect(importDialog).toBeVisible();
    const closeImport = importDialog.getByRole('button', { name: 'Close import dialog' });
    await expect(closeImport).toBeVisible();
    await closeImport.click();

    // 3. Open TXT Reader in portrait 375x667, test virtual keyboard shrink while editing highlight note
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/#/library');
    await page.getByText('Responsive Reading Handbook').first().click();
    await page.getByRole('button', { name: /Start Reading|Continue Reading/i }).click();
    await expect(
      page.locator('[data-reader-stage] p[data-para-index]').first()
    ).toBeVisible();

    const para = page.locator('p[data-para-index]', {
      hasText: 'Responsive TXT Highlight Passage',
    });
    for (let i = 0; i < 5; i++) {
      if (await para.isVisible().catch(() => false)) break;
      await page.getByRole('button', { name: 'Next page' }).last().click();
    }
    await expect(para).toBeVisible();
    await para.evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild!, 0);
      range.setEnd(el.firstChild!, 30);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    const hlPopover = page.locator('[data-highlight-popover="true"]');
    await expect(hlPopover).toBeVisible();
    await hlPopover.getByRole('button', { name: 'Add note' }).click();
    // Simulate virtual keyboard occupying bottom ~45% of screen (667 -> 360 height)
    await page.setViewportSize({ width: 375, height: 360 });
    const saveBtn = hlPopover.getByRole('button', { name: 'Save Highlight' });
    await expect(saveBtn).toBeVisible();
    await expect(async () => {
      const saveBox = await saveBtn.boundingBox();
      expect(saveBox).not.toBeNull();
      expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(360);
    }).toPass();
    await saveBtn.click();
    await expect(para.locator('mark')).toBeVisible();

    // Restore height & test Reading Environment popup + Offline mode
    await page.setViewportSize({ width: 375, height: 667 });
    await ctx.setOffline(true);

    await page
      .getByRole('button', { name: 'Reading theme and typography settings' })
      .click();
    const envDialog = page.getByRole('dialog', {
      name: 'Reading appearance and typography settings',
    });
    await expect(envDialog).toBeVisible();
    await envDialog.getByRole('button', { name: /Sepia/i }).click();
    await envDialog.getByRole('button', { name: 'Done' }).click();

    // Offline next/prev page navigation
    await page.getByRole('button', { name: 'Next page' }).last().click();
    await expect(page.locator('[data-reader-toolbar="bottom"]')).toContainText('%');

    await ctx.setOffline(false);
    await ctx.close();
  });
});
