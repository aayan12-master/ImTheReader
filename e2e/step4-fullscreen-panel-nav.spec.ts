import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

type BinaryPayload = Exclude<
  Parameters<Page['setInputFiles']>[1],
  string | ReadonlyArray<string> | ReadonlyArray<unknown>
>;

function getBuf(data: Uint8Array | string): BinaryPayload['buffer'] {
  const Buf = (
    globalThis as unknown as {
      Buffer: {
        from(d: Uint8Array | string, enc?: string): BinaryPayload['buffer'];
      };
    }
  ).Buffer;
  return typeof data === 'string' ? Buf.from(data, 'utf8') : Buf.from(data);
}

/**
 * Builds a realistic multi-chapter EPUB with nav in `OEBPS/toc/nav.xhtml`
 * pointing to `../Text/chapter%20N.xhtml` (relative + URL-encoded + #fragment),
 * plus distinct titlepage and mid-chapter passages.
 */
async function buildRealWorldEpub(): Promise<BinaryPayload['buffer']> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`
  );

  const manifest: string[] = [];
  const spine: string[] = [];
  const navLis: string[] = [];

  for (let ch = 1; ch <= 12; ch++) {
    const id = `ch${ch}`;
    const filename = `chapter ${ch}.xhtml`;
    const filePath = `OEBPS/Text/${filename}`;
    const opfHref = `Text/${encodeURI(filename)}`;
    const navHref = `../Text/${encodeURI(filename)}`;

    const paras = Array.from({ length: 45 }, (_, i) => {
      if (ch === 10 && i === 19) {
        return `\n      <p id="mid10">Chapter 10 paragraph 20: lantern light warmed the timber sill while steady rain drummed across the courtyard.</p>`;
      }
      return `\n      <p>\n        Chapter ${ch} paragraph ${i + 1}: steady literary prose fills the multi-page chapter with authentic indented whitespace.\n      </p>`;
    }).join('\n');

    zip.file(
      filePath,
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter ${ch}</title></head>
  <body>
    <div class="titlepage">
      <p class="kicker">PART ONE</p>
      <h1>Chapter ${ch}</h1>
      <h2>Harbor Section ${ch}</h2>
    </div>
    <div class="chapter-body">
      ${paras}
      <h3 id="sub-${ch}">Subsection ${ch}.1</h3>
      <p>Closing passage for Subsection ${ch}.1.</p>
    </div>
  </body>
</html>`
    );
    manifest.push(
      `<item id="${id}" href="${opfHref}" media-type="application/xhtml+xml"/>`
    );
    spine.push(`<itemref idref="${id}"/>`);
    navLis.push(
      `<li><a href="${navHref}">Chapter ${ch}</a>${
        ch === 3
          ? `<ol><li><a href="${navHref}#sub-${ch}">Subsection ${ch}.1</a></li></ol>`
          : ''
      }</li>`
    );
  }

  zip.file(
    'OEBPS/toc/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body><nav epub:type="toc"><ol>${navLis.join('\n')}</ol></nav></body>
</html>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">step4-realworld-epub</dc:identifier>
    <dc:title>Harbor Chronicles</dc:title>
    <dc:creator>Step Four Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="toc/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${manifest.join('\n')}
  </manifest>
  <spine>${spine.join('\n')}</spine>
</package>`
  );

  return getBuf(await zip.generateAsync({ type: 'uint8array' }));
}

function buildMultiChapterTxt(): BinaryPayload['buffer'] {
  const mkChapter = (n: number) =>
    Array.from({ length: 24 }, (_, i) =>
      `Chapter ${n} paragraph ${i + 1}: calm typography keeps exact reading position intact across fullscreen transitions and TOC jumps.`
    ).join('\n\n');
  return getBuf(
    `# Step 4 TXT Notebook\n\nChapter 1: First Dawn\n\n${mkChapter(1)}\n\nChapter 2: Harbor Noon\n\n${mkChapter(2)}\n\nChapter 3: Night Lantern\n\n${mkChapter(3)}\n`
  );
}

async function importAndOpen(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] }
) {
  await page.goto('/');
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readNow = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNow).toBeVisible({ timeout: 20_000 });
  await readNow.click();
  await expect(page.locator('[data-reader-toolbar="top"]')).toBeVisible();
}

async function isInActiveEpubColumn(
  page: Page,
  selector: string
): Promise<boolean> {
  return page.evaluate((sel) => {
    const iframe = document.querySelector('iframe');
    const doc = iframe?.contentDocument;
    const scroller = document.querySelector('.epub-container');
    const el = doc?.querySelector(sel);
    if (!el || !scroller) return false;
    const rect = el.getBoundingClientRect();
    return (
      rect.right > scroller.scrollLeft + 4 &&
      rect.left < scroller.scrollLeft + scroller.clientWidth - 4
    );
  }, selector);
}

async function ensureTopToolbarVisible(page: Page) {
  const topVisible = await page
    .locator('[data-reader-toolbar="top"]')
    .getAttribute('data-visible');
  if (topVisible !== 'true') {
    await page.keyboard.press('t');
    await expect(page.locator('[data-reader-toolbar="top"]')).toHaveAttribute(
      'data-visible',
      'true'
    );
  }
}

test.describe('Step 4 — F11, Native/Immersive Fullscreen & Reader Panel Navigation', () => {
  test('EPUB: preserves mid-chapter position across F11/width+height/native fullscreen transitions and keeps Reader Panel & relative TOC entries clickable throughout', async ({
    page,
  }) => {
    // Start narrower than 1100px column maxWidth so fullscreen transitions change BOTH width and height
    await page.setViewportSize({ width: 1024, height: 768 });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await importAndOpen(page, {
      name: 'harbor-chronicles.epub',
      mimeType: 'application/epub+zip',
      buffer: await buildRealWorldEpub(),
    });

    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    const frame = page.frameLocator('iframe').first();
    await expect(frame.locator('body p').first()).toBeVisible({
      timeout: 15_000,
    });

    // 1. Open Reader Panel & navigate via relative subfolder TOC (../Text/chapter%2010.xhtml) to Chapter 10
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page.getByRole('button', { name: 'Chapter 10', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 10' })).toBeVisible({
      timeout: 10_000,
    });
    await page.getByRole('button', { name: 'Table of contents' }).click();

    // Advance into the middle of Chapter 10 (title page is off-column; mid10 is visible)
    for (let i = 0; i < 8; i++) {
      if (await isInActiveEpubColumn(page, '#mid10')) break;
      await page.getByRole('button', { name: 'Next page' }).first().click();
      await page.waitForTimeout(240);
    }
    expect(await isInActiveEpubColumn(page, '#mid10')).toBe(true);
    expect(await isInActiveEpubColumn(page, 'h1')).toBe(false);

    // Mark live iframe instance so we verify zero EPUB remounts during fullscreen cycles
    await page.evaluate(() => {
      document
        .querySelector('iframe')
        ?.setAttribute('data-step4-iframe', 'preserved');
    });

    const getBookProgress = async () =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('imthereader-library', 1);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const books = await new Promise<
          Array<{ progress: { cfi?: string; percentage: number } }>
        >((resolve) => {
          const tx = db.transaction('books', 'readonly');
          const g = tx.objectStore('books').getAll();
          tx.oncomplete = () => resolve(g.result);
        });
        return {
          cfi: books[0]?.progress?.cfi,
          iframeTag: document
            .querySelector('iframe')
            ?.getAttribute('data-step4-iframe'),
        };
      });

    await page.waitForTimeout(350);
    const baseline = await getBookProgress();
    expect(baseline.cfi).toBeTruthy();
    expect(baseline.iframeTag).toBe('preserved');

    // 2–4. Repeated F11 key dispatches (parent + iframe) + width/height transitions must preserve #mid10 & CFI
    await page.keyboard.press('F11');
    await frame.locator('body').press('F11');
    for (let cycle = 0; cycle < 3; cycle++) {
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.waitForTimeout(420);
      expect(await isInActiveEpubColumn(page, '#mid10')).toBe(true);
      expect(await isInActiveEpubColumn(page, 'h1')).toBe(false);
      const fsState = await getBookProgress();
      expect(fsState.cfi).toBe(baseline.cfi);
      expect(fsState.iframeTag).toBe('preserved');

      await page.setViewportSize({ width: 1024, height: 768 });
      await page.waitForTimeout(420);
      expect(await isInActiveEpubColumn(page, '#mid10')).toBe(true);
      expect(await isInActiveEpubColumn(page, 'h1')).toBe(false);
      const restoredState = await getBookProgress();
      expect(restoredState.cfi).toBe(baseline.cfi);
      expect(restoredState.iframeTag).toBe('preserved');
    }

    // Enter Native Fullscreen (Fullscreen mode button) from mid-Chapter 10
    await ensureTopToolbarVisible(page);
    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await expect
      .poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
      .toBe(true);
    await page.waitForTimeout(350);
    expect(await isInActiveEpubColumn(page, '#mid10')).toBe(true);
    expect(await isInActiveEpubColumn(page, 'h1')).toBe(false);
    expect((await getBookProgress()).iframeTag).toBe('preserved');

    // 5–7. Open Reader Panel while in Native Fullscreen, select multiple TOC entries (including #sub-3 fragment), close & reopen
    await ensureTopToolbarVisible(page);
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await expect(panel).toBeVisible();

    await panel.getByRole('button', { name: 'Chapter 3', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 3' })).toBeVisible({
      timeout: 10_000,
    });

    await panel
      .getByRole('button', { name: 'Subsection 3.1', exact: true })
      .click();
    await page.waitForTimeout(300);
    expect(await isInActiveEpubColumn(page, '#sub-3')).toBe(true);

    await panel.getByRole('button', { name: 'Chapter 7', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 7' })).toBeVisible({
      timeout: 10_000,
    });

    // Close and reopen panel inside fullscreen, plus switch tabs & TOC
    await panel.getByRole('button', { name: 'Close reader panel' }).click();
    await expect(panel).toBeHidden();
    await ensureTopToolbarVisible(page);
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Marks' }).click();
    await expect(
      panel.getByRole('button', { name: 'Bookmark Current Position' })
    ).toBeVisible();
    await panel.getByRole('button', { name: 'Contents' }).click();
    await panel.getByRole('button', { name: 'Chapter 5', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 5' })).toBeVisible({
      timeout: 10_000,
    });

    // 8. Exit Native Fullscreen via button & verify panel + TOC still work cleanly, including during resize race
    await ensureTopToolbarVisible(page);
    await page
      .getByRole('button', { name: 'Exit immersive fullscreen' })
      .click();
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement))
      .toBeNull();

    // Ensure WebKit-prefixed fullscreen listener is also compatible
    await page.evaluate(() => {
      document.dispatchEvent(new Event('webkitfullscreenchange'));
    });

    await page.setViewportSize({ width: 1366, height: 820 });
    await page.waitForTimeout(30); // Intentionally click TOC while resize timer is still queued!
    await panel.getByRole('button', { name: 'Chapter 2', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 2' })).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(350);
    await expect(frame.locator('h1', { hasText: 'Chapter 2' })).toBeVisible();

    // Opening Reader Panel dismisses any active HighlightPopover so it never covers TOC clicks
    await panel.getByRole('button', { name: 'Close reader panel' }).click();
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      const p = doc?.querySelector('.chapter-body p');
      if (!doc || !win || !p?.firstChild) return;
      const r = doc.createRange();
      const textLen = (p.firstChild.textContent || '').length;
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, Math.min(28, textLen));
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(page.locator('[data-highlight-popover="true"]')).toBeVisible();
    await ensureTopToolbarVisible(page);
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await expect(page.locator('[data-highlight-popover="true"]')).toHaveCount(
      0
    );
    await panel.getByRole('button', { name: 'Chapter 8', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 8' })).toBeVisible({
      timeout: 10_000,
    });

    expect(pageErrors).toEqual([]);
  });

  test('TXT & Mobile Touch: preserves reading position across fullscreen transitions and keeps Reader Panel & TOC interactive', async ({
    page,
    browser,
  }) => {
    // 9. TXT desktop verification
    await page.setViewportSize({ width: 1100, height: 740 });
    await importAndOpen(page, {
      name: 'step4-notebook.txt',
      mimeType: 'text/plain',
      buffer: buildMultiChapterTxt(),
    });

    await expect(page.locator('[data-reader-toolbar="bottom"]')).toContainText(
      /Chapter 1/
    );
    await page.getByRole('button', { name: 'Next page' }).first().click();
    await page.getByRole('button', { name: 'Next page' }).first().click();
    const visibleBeforeText = await page
      .locator('[data-reader-stage] p[data-para-index]')
      .first()
      .textContent();
    expect(visibleBeforeText).toBeTruthy();

    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1100, height: 740 });
    await page.waitForTimeout(300);
    await expect(page.locator('[data-reader-stage]')).toContainText(
      visibleBeforeText!.slice(0, 32)
    );

    await ensureTopToolbarVisible(page);
    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await expect
      .poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
      .toBe(true);
    await ensureTopToolbarVisible(page);
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await panel
      .getByRole('button', { name: /Chapter 2: Harbor Noon/i })
      .click();
    await expect(page.locator('[data-reader-toolbar="bottom"]')).toContainText(
      /Chapter 2/
    );
    await ensureTopToolbarVisible(page);
    await page
      .getByRole('button', { name: 'Exit immersive fullscreen' })
      .click();
    await panel
      .getByRole('button', { name: /Chapter 3: Night Lantern/i })
      .click();
    await expect(page.locator('[data-reader-toolbar="bottom"]')).toContainText(
      /Chapter 3/
    );

    // 10. Mobile touch context: fullscreen + tap reveal + Reader Panel TOC selection
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    try {
      const mPage = await mobileCtx.newPage();
      await importAndOpen(mPage, {
        name: 'mobile-harbor.epub',
        mimeType: 'application/epub+zip',
        buffer: await buildRealWorldEpub(),
      });
      await expect(mPage.locator('iframe').first()).toBeVisible({
        timeout: 15_000,
      });
      const mFrame = mPage.frameLocator('iframe').first();
      await expect(mFrame.locator('body p').first()).toBeVisible({
        timeout: 15_000,
      });

      await mPage.getByRole('button', { name: 'Fullscreen mode' }).tap();
      await expect(mPage.locator('[data-immersive="true"]')).toBeVisible();
      await expect(
        mPage.locator('[data-reader-toolbar="top"]')
      ).toHaveAttribute('data-visible', 'false');

      const stageBox = await mPage
        .locator('[data-reader-stage]')
        .boundingBox();
      await mPage.touchscreen.tap(
        stageBox!.x + stageBox!.width / 2,
        stageBox!.y + stageBox!.height / 2
      );
      await expect(
        mPage.locator('[data-reader-toolbar="top"]')
      ).toHaveAttribute('data-visible', 'true');

      await mPage.getByRole('button', { name: 'Table of contents' }).tap();
      const mPanel = mPage.locator('[data-reader-panel]');
      await expect(mPanel).toBeVisible();
      await mPanel.getByRole('button', { name: 'Chapter 6', exact: true }).tap();
      await expect(mFrame.locator('h1', { hasText: 'Chapter 6' })).toBeVisible({
        timeout: 10_000,
      });

      // Reopen panel after mobile TOC closes it & switch to Chapter 4 after exiting fullscreen
      await ensureTopToolbarVisible(mPage);
      await mPage
        .getByRole('button', { name: 'Exit immersive fullscreen' })
        .tap();
      await expect(mPage.locator('[data-immersive="false"]')).toBeVisible();
      await mPage.getByRole('button', { name: 'Table of contents' }).tap();
      await expect(mPanel).toBeVisible();
      await mPanel.getByRole('button', { name: 'Chapter 4', exact: true }).tap();
      await expect(mFrame.locator('h1', { hasText: 'Chapter 4' })).toBeVisible({
        timeout: 10_000,
      });
    } finally {
      await mobileCtx.close();
    }
  });
});
