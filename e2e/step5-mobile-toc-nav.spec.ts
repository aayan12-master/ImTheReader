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
 * Builds a multi-chapter EPUB exercising mobile Reader Panel navigation:
 * - nested subfolder nav (`OEBPS/toc/nav.xhtml` -> `../Text/chapter%20N.xhtml`)
 * - nested TOC sub-entries with `#fragment`
 * - query-string TOC href (`?ref=toc`)
 * - case-variant href (`../text/chapter%208.xhtml`)
 * - non-navigable parent `<span>` group with navigable children
 */
async function buildMobileTocEpub(): Promise<BinaryPayload['buffer']> {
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

  for (let ch = 1; ch <= 10; ch++) {
    const id = `ch${ch}`;
    const filename = `chapter ${ch}.xhtml`;
    const filePath = `OEBPS/Text/${filename}`;
    const opfHref = `Text/${encodeURI(filename)}`;
    const navHref = `../Text/${encodeURI(filename)}`;

    const paras = Array.from({ length: 28 }, (_, i) =>
      `<p>Mobile chapter ${ch} paragraph ${i + 1}: steady prose filling multiple mobile pages so fragments sit off the first column.</p>`
    ).join('\n');

    zip.file(
      filePath,
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter ${ch}</title></head>
  <body>
    <h1>Chapter ${ch}</h1>
    ${paras}
    <h2 id="frag-${ch}">Section ${ch}.1</h2>
    <p>Closing passage for Section ${ch}.1.</p>
  </body>
</html>`
    );
    manifest.push(
      `<item id="${id}" href="${opfHref}" media-type="application/xhtml+xml"/>`
    );
    spine.push(`<itemref idref="${id}"/>`);

    if (ch === 3) {
      navLis.push(
        `<li><a href="${navHref}">Chapter 3</a><ol><li><a href="${navHref}#frag-3">Section 3.1</a></li></ol></li>`
      );
    } else if (ch === 7) {
      navLis.push(
        `<li><span>Part Two</span><ol><li><a href="${navHref}?ref=toc">Chapter 7</a></li></ol></li>`
      );
    } else if (ch === 8) {
      navLis.push(
        `<li><a href="../text/${encodeURI(filename)}">Chapter 8</a></li>`
      );
    } else {
      navLis.push(`<li><a href="${navHref}">Chapter ${ch}</a></li>`);
    }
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
<package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">step5-mobile-toc-epub</dc:identifier>
    <dc:title>Mobile TOC Chronicles</dc:title>
    <dc:creator>Step Five Author</dc:creator>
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
  const mkBody = (label: string) =>
    Array.from({ length: 16 }, (_, i) =>
      `Paragraph ${i + 1} inside ${label}: calm reading prose fills mobile viewports cleanly without matching chapter headings.`
    ).join('\n\n');

  return getBuf(
    `# Step 5 Mobile Notebook\n\nChapter 1: Dawn\n\n${mkBody('Dawn')}\n\nChapter 2: Harbor Noon\n\n${mkBody('Harbor Noon')}\n\nChapter 3: Lantern Dusk\n\n${mkBody('Lantern Dusk')}\n`
  );
}

async function importAndOpen(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] },
  useTap: boolean
) {
  await page.goto('/');
  const importBtn = page.getByRole('button', { name: /Import/i }).first();
  if (useTap) await importBtn.tap();
  else await importBtn.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readNow = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNow).toBeVisible({ timeout: 20_000 });
  if (useTap) await readNow.tap();
  else await readNow.click();
  await expect(page.locator('[data-reader-toolbar="top"]')).toBeVisible();
}

async function isInActiveEpubColumn(
  page: Page,
  selector: string
): Promise<boolean> {
  return page.evaluate((sel) => {
    const iframe = document.querySelector('iframe');
    const scroller = document.querySelector('.epub-container');
    const el = iframe?.contentDocument?.querySelector(sel);
    if (!el || !scroller) return false;
    const rect = el.getBoundingClientRect();
    return (
      rect.right > scroller.scrollLeft + 4 &&
      rect.left < scroller.scrollLeft + scroller.clientWidth - 4
    );
  }, selector);
}

async function ensureTopToolbarVisibleMobile(page: Page) {
  const topVisible = await page
    .locator('[data-reader-toolbar="top"]')
    .getAttribute('data-visible');
  if (topVisible !== 'true') {
    const box = await page.locator('[data-reader-stage]').boundingBox();
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(page.locator('[data-reader-toolbar="top"]')).toHaveAttribute(
      'data-visible',
      'true'
    );
  }
}

test.describe('Step 5 — Mobile Reader Panel Chapter Navigation', () => {
  test('EPUB mobile: navigates reliably on taps (including nested, fragment, query-string, case-variant, fullscreen, and rapid taps) and closes panel only after display', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await ctx.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await importAndOpen(
        page,
        {
          name: 'mobile-toc.epub',
          mimeType: 'application/epub+zip',
          buffer: await buildMobileTocEpub(),
        },
        true
      );
      await expect(page.locator('iframe').first()).toBeVisible({
        timeout: 15_000,
      });
      const frame = page.frameLocator('iframe').first();
      await expect(frame.locator('h1', { hasText: 'Chapter 1' })).toBeVisible({
        timeout: 15_000,
      });

      const panel = page.locator('[data-reader-panel]');

      // 1–4. Open panel, tap Chapter 10 (scrolled list), confirm navigation & clean panel close
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      await expect(panel).toBeVisible();
      const ch10 = panel.getByRole('button', { name: 'Chapter 10', exact: true });
      await ch10.scrollIntoViewIfNeeded();
      await ch10.tap();
      await expect(frame.locator('h1', { hasText: 'Chapter 10' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(panel).toBeHidden();

      // 5–6. Nested TOC entry with #fragment (cross-chapter AND same-chapter)
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      await panel.getByRole('button', { name: 'Section 3.1', exact: true }).tap();
      await expect(frame.locator('h1', { hasText: 'Chapter 3' })).toBeVisible({
        timeout: 10_000,
      });
      await expect.poll(() => isInActiveEpubColumn(page, '#frag-3')).toBe(true);
      await expect(panel).toBeHidden();

      // Same-chapter back to Chapter 3 start, then forward again to #frag-3
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      await panel.getByRole('button', { name: 'Chapter 3', exact: true }).tap();
      await expect.poll(() => isInActiveEpubColumn(page, 'h1')).toBe(true);
      await expect(panel).toBeHidden();

      // Nested under non-navigable <span> group with query string (?ref=toc)
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      const partTwo = panel.getByRole('button', { name: 'Part Two', exact: true });
      await expect(partTwo).toBeDisabled();
      const ch7 = panel.getByRole('button', { name: 'Chapter 7', exact: true });
      await ch7.scrollIntoViewIfNeeded();
      await ch7.tap();
      await expect(frame.locator('h1', { hasText: 'Chapter 7' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(panel).toBeHidden();

      // Case-variant relative href (../text/chapter%208.xhtml)
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      const ch8 = panel.getByRole('button', { name: 'Chapter 8', exact: true });
      await ch8.scrollIntoViewIfNeeded();
      await ch8.tap();
      await expect(frame.locator('h1', { hasText: 'Chapter 8' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(panel).toBeHidden();

      // 7. Repeat in fullscreen mode
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Fullscreen mode' }).tap();
      await expect(page.locator('[data-immersive="true"]')).toBeVisible();
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      await expect(panel).toBeVisible();
      await panel.getByRole('button', { name: 'Chapter 5', exact: true }).tap();
      await expect(frame.locator('h1', { hasText: 'Chapter 5' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(panel).toBeHidden();

      // 10. Repeated rapid taps must settle cleanly on the final chapter without premature wrong state
      await ensureTopToolbarVisibleMobile(page);
      await page.getByRole('button', { name: 'Table of contents' }).tap();
      await expect(panel).toBeVisible();
      await panel.getByRole('button', { name: 'Chapter 4', exact: true }).evaluate((el) => {
        (el as HTMLElement).click();
      });
      await panel.getByRole('button', { name: 'Chapter 9', exact: true }).evaluate((el) => {
        (el as HTMLElement).click();
      });
      await expect(frame.locator('h1', { hasText: 'Chapter 9' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(panel).toBeHidden();

      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test('TXT mobile & EPUB desktop: mobile TXT navigates and closes panel; desktop EPUB keeps panel open', async ({
    browser,
  }) => {
    // 8. TXT mobile paginated + scrolled
    const mobCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const mPage = await mobCtx.newPage();
      await importAndOpen(
        mPage,
        {
          name: 'mobile-notebook.txt',
          mimeType: 'text/plain',
          buffer: buildMultiChapterTxt(),
        },
        true
      );
      const mPanel = mPage.locator('[data-reader-panel]');
      await mPage.getByRole('button', { name: 'Table of contents' }).tap();
      await expect(mPanel).toBeVisible();
      await mPanel.getByRole('button', { name: /Chapter 2: Harbor Noon/i }).tap();
      await expect(mPage.locator('[data-reader-toolbar="bottom"]')).toContainText(
        /Chapter 2: Harbor Noon/
      );
      await expect(mPanel).toBeHidden();

      // Switch to Continuous Scroll and jump to Chapter 3
      await ensureTopToolbarVisibleMobile(mPage);
      await mPage
        .getByRole('button', { name: 'Reading theme and typography settings' })
        .tap();
      await mPage.getByRole('button', { name: 'Continuous Scroll' }).tap();
      await mPage.getByRole('button', { name: 'Done' }).tap();
      await ensureTopToolbarVisibleMobile(mPage);
      await mPage.getByRole('button', { name: 'Table of contents' }).tap();
      await mPanel.getByRole('button', { name: /Chapter 3: Lantern Dusk/i }).tap();
      await expect(mPage.locator('[data-reader-toolbar="bottom"]')).toContainText(
        /Chapter 3: Lantern Dusk/
      );
      await expect(mPanel).toBeHidden();
    } finally {
      await mobCtx.close();
    }

    // 9. Desktop behavior unchanged: panel remains open after clicking TOC chapter
    const deskCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    try {
      const dPage = await deskCtx.newPage();
      await importAndOpen(
        dPage,
        {
          name: 'desktop-toc.epub',
          mimeType: 'application/epub+zip',
          buffer: await buildMobileTocEpub(),
        },
        false
      );
      const dFrame = dPage.frameLocator('iframe').first();
      await expect(dFrame.locator('h1', { hasText: 'Chapter 1' })).toBeVisible({
        timeout: 15_000,
      });
      await dPage.getByRole('button', { name: 'Table of contents' }).click();
      const dPanel = dPage.locator('[data-reader-panel]');
      await expect(dPanel).toBeVisible();
      await dPanel.getByRole('button', { name: 'Chapter 6', exact: true }).click();
      await expect(dFrame.locator('h1', { hasText: 'Chapter 6' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(dPanel).toBeVisible();
    } finally {
      await deskCtx.close();
    }
  });
});
