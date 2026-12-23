import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

type BinaryPayload = Exclude<
  Parameters<Page['setInputFiles']>[1],
  string | ReadonlyArray<string> | ReadonlyArray<unknown>
>;

function getBuf(data: Uint8Array | string): BinaryPayload['buffer'] {
  const Buf = (
    globalThis as unknown as {
      Buffer: { from(d: Uint8Array | string, enc?: string): BinaryPayload['buffer'] };
    }
  ).Buffer;
  return typeof data === 'string' ? Buf.from(data, 'utf8') : Buf.from(data);
}

async function buildTwelveChapterEpub(): Promise<BinaryPayload['buffer']> {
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
    const paras = Array.from({ length: 45 }, (_, i) => {
      if (ch === 10 && i === 19) {
        return `\n      <p class="body">\n        Chapter 10 paragraph 20: lantern light warmed the timber sill while steady rain drummed across the courtyard.\n      </p>`;
      }
      if (ch === 10 && i === 20) {
        return `\n      <p class="body">\n        മലയാളം ഉദാഹരണ ഖണ്ഡിക: തിരക്കില്ലാത്ത വായനയ്ക്കിടെ മഴയുടെ ശബ്ദം ജനാലയ്ക്കരികിൽ ശാന്തമായി ഒഴുകിക്കൊണ്ടിരുന്നു. Multilingual inline check across wrapped lines.\n      </p>`;
      }
      if (ch === 10 && i === 21) {
        return `\n      <p class="body">\n        Chapter 10 paragraph 22: second boundary paragraph after the Malayalam passage for cross-paragraph precision.\n      </p>`;
      }
      return `\n      <p class="body">\n        Chapter ${ch} paragraph ${i + 1}: steady literary prose fills the multi-page chapter with authentic indented whitespace and calm punctuation.\n      </p>`;
    }).join('\n');

    zip.file(
      `OEBPS/${id}.xhtml`,
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter ${ch}</title></head>
  <body>
    <div class="titlepage">
      <p class="kicker">PART ONE</p>
      <h1>Chapter ${ch}</h1>
      <h2>The Quiet Harbor</h2>
    </div>
    <div class="chapter-body">
      ${paras}
    </div>
  </body>
</html>`
    );
    manifest.push(
      `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`
    );
    spine.push(`<itemref idref="${id}"/>`);
    navLis.push(`<li><a href="${id}.xhtml">Chapter ${ch}</a></li>`);
  }

  zip.file(
    'OEBPS/nav.xhtml',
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
    <dc:identifier id="uid">regression-twelve-ch-epub</dc:identifier>
    <dc:title>Twelve Chapters Harbor</dc:title>
    <dc:creator>Regression Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${manifest.join('\n')}
  </manifest>
  <spine>${spine.join('\n')}</spine>
</package>`
  );

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return getBuf(uint8);
}

function buildMultilingualTxtBuffer(): BinaryPayload['buffer'] {
  const ch1 = Array.from({ length: 18 }, (_, i) => {
    if (i === 7) {
      return 'TXT Chapter One Anchor: quiet wooden desk beside the rain-washed window.';
    }
    if (i === 8) {
      return 'മലയാളം വായനാ ഖണ്ഡിക: സായാഹ്നത്തിലെ മഴയിൽ ജനാലയ്ക്കരികെ വിളക്ക് തെളിഞ്ഞുനിൽക്കുമ്പോൾ അക്ഷരങ്ങൾ തെളിമയോടെ വായിക്കാൻ സാധിക്കുന്നു.';
    }
    return `Chapter one paragraph ${i + 1}: steady literary prose continues across several wrapped lines so pagination and selection precision work reliably.`;
  }).join('\n\n');

  const ch2 = Array.from({ length: 18 }, (_, i) => {
    if (i === 9) {
      return 'TXT Chapter Two Anchor: morning wind stirred the pages near the open balcony.';
    }
    return `Chapter two paragraph ${i + 1}: balanced typography preserves every character position across viewport resizes and immersive transitions.`;
  }).join('\n\n');

  return getBuf(
    `# Multilingual Test Notebook\n\nChapter 1: Morning\n\n${ch1}\n\nChapter 2: Dusk\n\n${ch2}\n`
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

test.describe('ImTheReader — F11, Immersive Mode, Toolbar Auto-Hide & Precision Highlighting', () => {
  test('EPUB: preserves mid-Chapter-10 CFI and passage across repeated F11-like resizes, font/spacing edits, native fullscreen, and immersive mode', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await importAndOpen(page, {
      name: 'twelve-chapters.epub',
      mimeType: 'application/epub+zip',
      buffer: await buildTwelveChapterEpub(),
    });

    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    const frame = page.frameLocator('iframe').first();
    await expect(frame.locator('body p').first()).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page.getByRole('button', { name: 'Chapter 10' }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 10' })).toBeVisible({
      timeout: 10_000,
    });
    // Close TOC so full stage is unobstructed
    await page.getByRole('button', { name: 'Table of contents' }).click();

    for (let i = 0; i < 3; i++) {
      await page.getByRole('button', { name: 'Next page' }).first().click();
      await page.waitForTimeout(250);
    }

    await expect(
      frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
    ).toBeVisible();

    // Tag the live Chapter 10 iframe instance right before F11/fullscreen cycles
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      if (iframe) iframe.setAttribute('data-test-instance', 'original-iframe');
    });

    const readProgressState = async () =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const q = indexedDB.open('imthereader-library', 1);
          q.onsuccess = () => resolve(q.result);
          q.onerror = () => reject(q.error);
        });
        const books = await new Promise<
          Array<{ progress: { cfi?: string; percentage: number } }>
        >((resolve) => {
          const tx = db.transaction('books', 'readonly');
          const g = tx.objectStore('books').getAll();
          tx.oncomplete = () => resolve(g.result);
        });
        const scroller = document.querySelector('.epub-container');
        const iframe = document.querySelector('iframe');
        return {
          cfi: books[0]?.progress?.cfi,
          scrollLeft: scroller?.scrollLeft ?? -1,
          iframeInstance: iframe?.getAttribute('data-test-instance'),
        };
      });

    await page.waitForTimeout(350);
    const before = await readProgressState();
    expect(before.cfi).toBeTruthy();
    expect(before.scrollLeft).toBeGreaterThan(1500);
    expect(before.iframeInstance).toBe('original-iframe');

    // Repeat F11-like two-step viewport transitions 3 times: must NEVER jump back to Chapter 10 title page
    for (let cycle = 0; cycle < 3; cycle++) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(35);
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.waitForTimeout(450);

      await expect(
        frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
      ).toBeVisible();
      const mid = await readProgressState();
      expect(mid.cfi).toBe(before.cfi);
      expect(mid.iframeInstance).toBe('original-iframe');
      expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.waitForTimeout(450);

      const restored = await readProgressState();
      expect(restored.cfi).toBe(before.cfi);
      expect(restored.scrollLeft).toBe(before.scrollLeft);
      expect(restored.iframeInstance).toBe('original-iframe');
      await expect(
        frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
      ).toBeVisible();
    }

    // Create a highlight in the visible passage and measure first-use selection latency
    // (select via DOM Range + pointerdown/pointerup in iframe to avoid Chromium headless CDP mouse-drag hang over scrolled OOP iframe)
    const tPointerUp = await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = Array.from(doc.querySelectorAll('p')).find((el) =>
        el.textContent?.includes('Chapter 10 paragraph 20')
      )!;
      const textNode = p.firstChild!;
      doc.dispatchEvent(
        new win.PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: 10,
          clientY: 10,
        })
      );
      const range = doc.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(36, (textNode.textContent || '').length));
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const ts = performance.now();
      doc.dispatchEvent(
        new win.PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: 180,
          clientY: 10,
        })
      );
      doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
      return ts;
    });
    await expect(page.locator('[data-highlight-popover="true"]')).toBeVisible({
      timeout: 2000,
    });
    const firstSelectionLatencyMs = await page.evaluate(
      (t0) => Math.round(performance.now() - t0),
      tPointerUp
    );
    console.log(`[timing] EPUB first-selection highlight popover latency: ${firstSelectionLatencyMs}ms`);
    expect(firstSelectionLatencyMs).toBeLessThan(150);

    await page.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(page.locator('g.imthereader-hl rect').first()).toBeVisible();

    // Reveal auto-hidden toolbar after idle resize cycles, then change font size
    if (
      !(await page
        .getByRole('button', { name: 'Reading theme and typography settings' })
        .isVisible())
    ) {
      await page.keyboard.press('t');
    }
    await page
      .getByRole('button', { name: 'Reading theme and typography settings' })
      .click();
    await page.getByRole('button', { name: 'Increase font size' }).click();
    await page.getByRole('button', { name: 'Done' }).click();

    // 1) Simulate F11 browser fullscreen already active, then enter Immersive Mode (also enters Native Fullscreen API)
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(350);
    if (
      !(await page
        .getByRole('button', { name: 'Fullscreen mode' })
        .isVisible())
    ) {
      await page.keyboard.press('t');
    }
    await page.getByRole('button', { name: 'Fullscreen mode' }).click();
    await expect(page.locator('[data-immersive="true"]')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
      .toBe(true);
    await expect(
      frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
    ).toBeVisible();

    // Window resize notification while Immersive Mode is active must not conflict or exit immersive
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(250);
    await expect(page.locator('[data-immersive="true"]')).toBeVisible();
    await expect(
      frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
    ).toBeVisible();

    // Exit Immersive Mode via toolbar control -> also exits native fullscreen, keeping F11 viewport (1920x1080) & exact passage
    await page.keyboard.press('t');
    await page.getByRole('button', { name: 'Exit immersive fullscreen' }).click();
    await expect(page.locator('[data-immersive="false"]')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement))
      .toBeNull();
    await expect(
      frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
    ).toBeVisible();

    // Exit simulated F11 back to 1280x720 -> passage stays intact
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(450);
    await expect(
      frame.locator('p', { hasText: 'Chapter 10 paragraph 20' })
    ).toBeVisible();

    // Switch chapters and return via Highlight -> pulses ONLY highlight, while Bookmark NEVER pulses
    if (
      !(await page
        .getByRole('button', { name: 'Table of contents' })
        .isVisible())
    ) {
      await page.keyboard.press('t');
    }
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page.getByRole('button', { name: 'Chapter 2', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 2' })).toBeVisible({
      timeout: 10_000,
    });
    await page.getByRole('button', { name: 'Bookmark current location' }).click();
    await page.getByRole('button', { name: 'Chapter 5', exact: true }).click();
    await expect(frame.locator('h1', { hasText: 'Chapter 5' })).toBeVisible({
      timeout: 10_000,
    });

    await page.locator('[data-reader-panel]').getByRole('button', { name: 'Marks' }).click();
    await page.locator('[data-reader-panel]').locator('button', { hasText: 'Chapter 2' }).first().click();
    await expect(frame.locator('h1', { hasText: 'Chapter 2' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('[data-imthereader-nav-pulse="true"]')).toHaveCount(0);

    await page.locator('[data-reader-panel]').getByRole('button', { name: 'Notes' }).click();
    await page.locator('[data-reader-panel]').locator('button', { hasText: /Chapter 10 paragraph 20/i }).first().click();
    await expect(page.locator('[data-imthereader-nav-pulse="true"]')).toBeVisible();
  });

  test('EPUB & TXT: Malayalam and mixed-language multiline highlights cover glyph lines only without empty-space bleed', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    // 1) Verify TXT Malayalam + trimmed whitespace selection
    await importAndOpen(page, {
      name: 'malayalam-notes.txt',
      mimeType: 'text/plain',
      buffer: buildMultilingualTxtBuffer(),
    });

    const mlPara = page.locator('p[data-para-index]', {
      hasText: 'മലയാളം വായനാ ഖണ്ഡിക',
    });
    for (let i = 0; i < 4; i++) {
      if (await mlPara.isVisible().catch(() => false)) break;
      await page.getByRole('button', { name: 'Next page' }).first().click();
    }
    await expect(mlPara).toBeVisible();
    // Allow page-turn slide animation to settle before reading pointer drag coordinates
    await page.waitForTimeout(280);

    // Drag across Malayalam paragraph with mouse & verify latency + highlight precision
    const mlBox = await mlPara.boundingBox();
    expect(mlBox).not.toBeNull();
    await page.mouse.move(mlBox!.x + 6, mlBox!.y + 10);
    await page.mouse.down();
    await page.mouse.move(mlBox!.x + mlBox!.width * 0.65, mlBox!.y + mlBox!.height - 10, {
      steps: 6,
    });
    const tTxtUp = Date.now();
    await page.mouse.up();
    await expect(page.locator('[data-highlight-popover="true"]')).toBeVisible({
      timeout: 1000,
    });
    const txtFirstLatencyMs = Date.now() - tTxtUp;
    console.log(`[timing] TXT first-selection highlight popover latency: ${txtFirstLatencyMs}ms`);
    expect(txtFirstLatencyMs).toBeLessThan(120);

    // Accessibility checks on HighlightPopover
    await expect(
      page
        .locator('[data-highlight-popover="true"]')
        .getByRole('button', { name: /Highlight/i })
        .first()
    ).toHaveAttribute('aria-pressed');
    await expect(
      page.getByRole('button', { name: 'Save Highlight' })
    ).toBeVisible();
    await page.getByRole('button', { name: 'Save Highlight' }).click();

    const mark = mlPara.locator('mark').first();
    await expect(mark).toBeVisible();
    const markStats = await mark.evaluate((el) => {
      const text = el.textContent || '';
      const cs = getComputedStyle(el);
      const rects = Array.from(el.getClientRects());
      return {
        startsOrEndsWithSpace: /^\s|\s$/.test(text),
        display: cs.display,
        rectCount: rects.length,
        hasMultiLineTightBands: rects.every((r) => r.height > 8 && r.height < 45),
      };
    });
    expect(markStats.startsOrEndsWithSpace).toBe(false);
    expect(markStats.display).toBe('inline');
    expect(markStats.rectCount).toBeGreaterThanOrEqual(2);
    expect(markStats.hasMultiLineTightBands).toBe(true);

    // 2) Verify EPUB Malayalam cross-paragraph highlight excludes blank gap between paragraphs
    await importAndOpen(page, {
      name: 'malayalam-epub.epub',
      mimeType: 'application/epub+zip',
      buffer: await buildTwelveChapterEpub(),
    });
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    const frame = page.frameLocator('iframe').first();
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page.getByRole('button', { name: 'Chapter 10' }).click();
    await page.getByRole('button', { name: 'Table of contents' }).click();

    for (let i = 0; i < 4; i++) {
      if (
        await frame
          .locator('p', { hasText: 'മലയാളം ഉദാഹരണ ഖണ്ഡിക' })
          .isVisible()
          .catch(() => false)
      ) {
        break;
      }
      await page.getByRole('button', { name: 'Next page' }).first().click();
      await page.waitForTimeout(200);
    }

    await expect(
      frame.locator('p', { hasText: 'മലയാളം ഉദാഹരണ ഖണ്ഡിക' })
    ).toBeVisible();

    await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const p1 = Array.from(doc.querySelectorAll('p')).find((p) =>
        p.textContent?.includes('മലയാളം ഉദാഹരണ ഖണ്ഡിക')
      )!;
      const p2 = Array.from(doc.querySelectorAll('p')).find((p) =>
        p.textContent?.includes('Chapter 10 paragraph 22')
      )!;
      const range = doc.createRange();
      range.setStart(p1.firstChild!, 0);
      range.setEnd(p2.firstChild!, 35);
      const sel = doc.defaultView!.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    await expect(page.locator('[data-highlight-popover="true"]')).toBeVisible({
      timeout: 1000,
    });
    await page.getByRole('button', { name: 'Save Highlight' }).click();

    await expect(page.locator('g.imthereader-hl rect').first()).toBeVisible({
      timeout: 5000,
    });
    const rectCheck = await page.evaluate(() => {
      const rects = Array.from(document.querySelectorAll('g.imthereader-hl rect')).map(
        (r) => {
          const br = r.getBoundingClientRect();
          return {
            y: br.y,
            h: br.height,
            w: br.width,
          };
        }
      );
      return {
        count: rects.length,
        allLineHeightsTight: rects.every((r) => r.h > 8 && r.h < 42 && r.w > 4),
      };
    });
    expect(rectCheck.count).toBeGreaterThanOrEqual(2);
    expect(rectCheck.allLineHeightsTight).toBe(true);
  });

  test('TXT: normal-mode toolbar auto-hides smoothly after inactivity, blocks hide while UI/selection is open, and never resets reading position', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await importAndOpen(page, {
      name: 'autohide-verify.txt',
      mimeType: 'text/plain',
      buffer: buildMultilingualTxtBuffer(),
    });

    await expect(page.locator('[data-reader-toolbar="bottom"]')).toContainText(
      /1\/\d+/
    );
    await page.getByRole('button', { name: 'Next page' }).first().click();
    await expect(page.locator('[data-reader-toolbar="bottom"]')).toContainText(
      /2\/\d+/
    );
    const initialFooter = await page.locator('[data-reader-toolbar="bottom"]').textContent();

    // Auto-hide after ~2.8s inactivity in normal mode
    await expect(page.locator('[data-reader-toolbar="top"]')).toHaveAttribute(
      'data-visible',
      'false',
      { timeout: 5000 }
    );
    await expect(page.locator('[data-reader-toolbar="bottom"]')).toHaveAttribute(
      'data-visible',
      'false'
    );

    // Reveal via mouse move & confirm pagination/position stayed intact
    await page.mouse.move(400, 300);
    await page.mouse.move(430, 320);
    await expect(page.locator('[data-reader-toolbar="top"]')).toHaveAttribute(
      'data-visible',
      'true'
    );
    expect(await page.locator('[data-reader-toolbar="bottom"]').textContent()).toBe(
      initialFooter
    );

    // Opening sidebar prevents toolbar auto-hide
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await expect(page.locator('[data-reader-panel]')).toBeVisible();
    await page.waitForTimeout(2900);
    await expect(page.locator('[data-reader-toolbar="top"]')).toHaveAttribute(
      'data-visible',
      'true'
    );
    await page.getByRole('button', { name: 'Table of contents' }).click();

    // F11 resize on TXT preserves exact passage
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(300);
    await expect(page.locator('[data-reader-stage] p[data-para-index]').first()).toBeVisible();

    // Escape dismisses open HighlightPopover without breaking reading state
    await page.evaluate(() => {
      const p = document.querySelector('p[data-para-index]');
      if (!p?.firstChild) return;
      const r = document.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, 12);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(page.locator('[data-highlight-popover="true"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-highlight-popover="true"]')).toHaveCount(0);
  });
});
