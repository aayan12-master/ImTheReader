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

async function buildTwoChapterEpub(title = 'Selection Latency EPUB'): Promise<BinaryPayload['buffer']> {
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

  const filler = (prefix: string, count: number) =>
    Array.from(
      { length: count },
      (_, i) =>
        `<p id="${prefix}-${i + 1}">${prefix} passage ${i + 1}: clear brass lantern light spilled calmly across open folio pages during steady rain.</p>`
    ).join('\n');

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title></head>
  <body>
    <h1>Chapter 1: Selection Study</h1>
    <p id="top-para" tabindex="0">Topmost anchor line: immediate highlight toolbar responsiveness begins on the very first word released by mouse, touch, or Shift+Arrow keyboard selection.</p>
    <p id="multiline-para">Second wrapped paragraph with ample length so multi-line selection spans cleanly across multiple visual lines on desktop and narrow mobile screens without losing range integrity or exact quote characters.</p>
    ${filler('ch1', 26)}
  </body>
</html>`
  );

  zip.file(
    'OEBPS/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 2</title></head>
  <body>
    <h1>Chapter 2: Switched Listeners</h1>
    <p id="ch2-para" tabindex="0">Chapter two listener check: switching spine documents preserves instant selection emission with zero stale handlers.</p>
    ${filler('ch2', 12)}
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
        <li><a href="ch1.xhtml">Chapter 1</a></li>
        <li><a href="ch2.xhtml">Chapter 2</a></li>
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
    <dc:identifier id="uid">imthereader-sel-${encodeURIComponent(title)}</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:creator>Latency Tester</dc:creator>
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

function buildTxtSample(title = 'Selection Latency TXT'): BinaryPayload['buffer'] {
  const paras = [
    `Chapter 1: Opening Folio`,
    `Top TXT paragraph: immediate mouse release displays the highlight toolbar reliably on the very first attempt.`,
    `Long multiline TXT passage designed to wrap across several lines so color switching, margin notes, typography resizing, scrolled mode, and exact saved highlight text can be verified cleanly.`,
    ...Array.from(
      { length: 24 },
      (_, i) => `Filler TXT line ${i + 1} with calm literary cadence across paginated and continuous scroll modes.`
    ),
  ];
  return getNodeBuffer().from(`# ${title}\n\n${paras.join('\n\n')}`, 'utf8');
}

async function importAndOpenBook(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] },
  isEpub: boolean
) {
  await page.goto('/#/library');
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readNow = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNow).toBeVisible({ timeout: 20_000 });
  await readNow.click();
  if (isEpub) {
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.frameLocator('iframe').first().locator('body p').first()).toBeVisible({
      timeout: 15_000,
    });
  } else {
    await expect(page.locator('p[data-para-index]').first()).toBeVisible({ timeout: 15_000 });
  }
}

async function readHighlightsFromDb(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const q = indexedDB.open('imthereader-library', 1);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    return new Promise<Array<{ id: string; color: string; quote: string; note: string }>>((resolve) => {
      const tx = db.transaction('highlights', 'readonly');
      const req = tx.objectStore('highlights').getAll();
      tx.oncomplete = () => resolve(req.result);
    });
  });
}

test.describe('Step 2 — Highlight Toolbar Latency & Selection Reliability', () => {
  test('EPUB: instant first selection (<100ms), all 5 colors, range preservation, Shift+Arrow keyboard selection, chapter switch, and book switch isolation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await importAndOpenBook(
      page,
      {
        name: 'epub-sel-a.epub',
        mimeType: 'application/epub+zip',
        buffer: await buildTwoChapterEpub('Latency Book A'),
      },
      true
    );

    const popover = page.locator('[data-highlight-popover="true"]');

    // 1. Fresh-load FIRST selection in EPUB iframe via synthetic mouse/pointer release
    const firstExpectedQuote = 'Topmost anchor line';
    const epubFirstTiming = await page.evaluate((textToSelect) => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = doc.getElementById('top-para')!;
      const node = p.firstChild!;
      const idx = (node.textContent || '').indexOf(textToSelect);
      doc.dispatchEvent(
        new win.PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0 })
      );
      const r = doc.createRange();
      r.setStart(node, idx);
      r.setEnd(node, idx + textToSelect.length);
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      const t0 = performance.now();
      return { t0 };
    }, firstExpectedQuote);

    // Trigger pointerup + mouseup in browser & await visible popover measuring exact browser elapsed time
    const firstLatencyMs = await page.evaluate(
      (t0) =>
        new Promise<number>((resolve) => {
          const obs = new MutationObserver(() => {
            if (document.querySelector('[data-highlight-popover="true"]')) {
              obs.disconnect();
              resolve(performance.now() - t0);
            }
          });
          obs.observe(document.body, { childList: true, subtree: true });
          const iframe = document.querySelector('iframe')!;
          const doc = iframe.contentDocument!;
          const win = iframe.contentWindow!;
          doc.dispatchEvent(
            new win.PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0 })
          );
          doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, button: 0 }));
          setTimeout(() => {
            obs.disconnect();
            resolve(-1);
          }, 1500);
        }),
      epubFirstTiming.t0
    );
    console.log(`[step2] EPUB first-selection exact DOM mount latency: ${firstLatencyMs.toFixed(1)}ms`);
    expect(firstLatencyMs).toBeGreaterThanOrEqual(0);
    expect(firstLatencyMs).toBeLessThan(100);
    await expect(popover).toBeVisible();

    // 2. Verify selection Range stayed preserved & non-collapsed while trying all 5 highlight colors + adding note
    for (const label of [
      'Highlight Warm Sun',
      'Highlight Sage',
      'Highlight Periwinkle',
      'Highlight Muted Rose',
      'Highlight Terracotta',
    ]) {
      await popover.getByRole('button', { name: label }).click();
    }
    await popover.getByRole('button', { name: 'Add note' }).click();
    await popover.getByRole('textbox').fill('Step 2 verified note');

    const preservedState = await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const sel = iframe.contentWindow?.getSelection();
      const box = document
        .querySelector('[data-highlight-popover="true"]')!
        .getBoundingClientRect();
      return {
        selectedText: sel?.toString().trim() ?? '',
        isCollapsed: sel?.isCollapsed ?? true,
        insideViewport:
          box.left >= 0 &&
          box.top >= 0 &&
          box.right <= window.innerWidth &&
          box.bottom <= window.innerHeight,
      };
    });
    expect(preservedState.isCollapsed).toBe(false);
    expect(preservedState.selectedText).toBe(firstExpectedQuote);
    expect(preservedState.insideViewport).toBe(true);

    // 3. Save highlight & reopen it
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();
    const saved = await readHighlightsFromDb(page);
    expect(saved).toHaveLength(1);
    expect(saved[0].quote).toBe(firstExpectedQuote);
    expect(saved[0].color).toBe('terracotta');
    expect(saved[0].note).toBe('Step 2 verified note');

    await page.locator('g.imthereader-hl').first().click({ force: true });
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Update highlight' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // 4. Rapid selection & deselection + keyboard Shift+ArrowRight inside EPUB iframe (must NOT turn page!)
    const keyboardCheck = await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = doc.getElementById('multiline-para')!;
      const sel = win.getSelection()!;
      sel.collapse(p.firstChild!, 0);
      for (let i = 0; i < 6; i++) {
        sel.modify('extend', 'forward', 'character');
      }
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true })
      );
      return { selected: sel.toString(), len: sel.toString().length };
    });
    expect(keyboardCheck.len).toBeGreaterThanOrEqual(5);
    await expect(popover).toBeVisible({ timeout: 500 });
    await expect(page.frameLocator('iframe').first().locator('#top-para')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // 5. Switch to Chapter 2 -> listeners remain responsive immediately on new chapter iframe
    if (!(await page.getByRole('button', { name: 'Table of contents' }).isVisible())) {
      await page.keyboard.press('t');
    }
    await page.getByRole('button', { name: 'Table of contents' }).click();
    await page.getByRole('button', { name: 'Chapter 2' }).click();
    await expect(page.frameLocator('iframe').first().locator('#ch2-para')).toBeVisible({
      timeout: 10_000,
    });
    await page.getByRole('button', { name: 'Table of contents' }).click();

    await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = doc.getElementById('ch2-para')!;
      const r = doc.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 26);
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible({ timeout: 500 });
    await page.keyboard.press('Escape');

    // 6. Switch between books -> no stale listener or leaked state
    await importAndOpenBook(
      page,
      {
        name: 'epub-sel-b.epub',
        mimeType: 'application/epub+zip',
        buffer: await buildTwoChapterEpub('Latency Book B'),
      },
      true
    );
    await expect(popover).toHaveCount(0);
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = doc.getElementById('top-para')!;
      const r = doc.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 19);
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible({ timeout: 500 });
  });

  test('TXT & 6 Mobile Viewports: fast first selection, typography/scrolled selection, Shift+Arrow keyboard, touch teardrop protection, and viewport edge placement', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await importAndOpenBook(
      page,
      {
        name: 'txt-sel.txt',
        mimeType: 'text/plain',
        buffer: buildTxtSample('TXT Selection Edition'),
      },
      false
    );

    const popover = page.locator('[data-highlight-popover="true"]');
    const firstPara = page.locator('p[data-para-index]').first();
    const box = (await firstPara.boundingBox())!;

    // 1. Real fresh-load mouse drag first selection in TXT & measure exact DOM latency
    await page.mouse.move(box.x + 8, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 220, box.y + 10, { steps: 3 });

    // Attach MutationObserver right before page.mouse.up() so t0 is strictly at release
    await page.evaluate(() => {
      (window as unknown as { __txtObsMs?: number }).__txtObsMs = undefined;
      const obs = new MutationObserver(() => {
        if (document.querySelector('[data-highlight-popover="true"]')) {
          (window as unknown as { __txtObsMs?: number }).__txtObsMs = performance.now();
          obs.disconnect();
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
    });
    const tRelease = await page.evaluate(() => performance.now());
    await page.mouse.up();
    await expect(popover).toBeVisible({ timeout: 500 });
    const releaseLatencyMs = await page.evaluate((t0) => {
      const obsTs = (window as unknown as { __txtObsMs?: number }).__txtObsMs;
      return obsTs ? Math.max(0, obsTs - t0) : performance.now() - t0;
    }, tRelease);
    console.log(`[step2] TXT first-selection exact release latency: ${releaseLatencyMs.toFixed(1)}ms`);
    expect(releaseLatencyMs).toBeLessThan(100);

    // Save highlight & confirm exact selected text saved
    const liveSelTxt = await page.evaluate(() => window.getSelection()?.toString().trim() ?? '');
    expect(liveSelTxt.length).toBeGreaterThan(5);
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();
    const txtSaved = await readHighlightsFromDb(page);
    expect(txtSaved.some((h) => h.quote === liveSelTxt)).toBe(true);

    // 2. Keyboard Shift+ArrowRight selection on TXT must not turn page & shows popover
    await page.evaluate(() => {
      const p = document.querySelectorAll('p[data-para-index]')[1];
      const sel = window.getSelection()!;
      sel.collapse(p.firstChild!, 0);
      for (let i = 0; i < 8; i++) sel.modify('extend', 'forward', 'character');
    });
    await expect(popover).toBeVisible({ timeout: 500 });
    await expect(firstPara).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // 3. Change font size & line height + switch to Continuous Scroll -> selection still works
    if (!(await page.getByRole('button', { name: 'Reading theme and typography settings' }).isVisible())) {
      await page.keyboard.press('t');
    }
    await page.getByRole('button', { name: 'Reading theme and typography settings' }).click();
    await page.getByRole('button', { name: 'Increase font size' }).click();
    await page.getByRole('button', { name: 'Continuous Scroll' }).click();
    await page.getByRole('button', { name: 'Done' }).click();

    // 4. Test multiline selection & viewport positioning across all 6 mobile viewports
    const mobileViewports = [
      { width: 320, height: 568 },
      { width: 360, height: 640 },
      { width: 360, height: 800 },
      { width: 375, height: 667 },
      { width: 390, height: 844 },
      { width: 412, height: 915 },
    ];

    for (const vp of mobileViewports) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(100);
      const tTouch = await page.evaluate(() => {
        const p = document.querySelectorAll('p[data-para-index]')[1];
        const r = document.createRange();
        const text = p.firstChild!.textContent || '';
        r.setStart(p.firstChild!, 0);
        r.setEnd(p.firstChild!, Math.min(72, text.length));
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        const ts = performance.now();
        p.dispatchEvent(new Event('touchend', { bubbles: true }));
        return ts;
      });
      await expect(popover).toBeVisible({ timeout: 500 });
      const touchLatency = await page.evaluate((t0) => performance.now() - t0, tTouch);
      expect(touchLatency).toBeLessThan(200);

      // Verify popover fits inside mobile viewport & does not overlap selection rect
      const geo = await page.evaluate(() => {
        const pop = document.querySelector('[data-highlight-popover="true"]')!.getBoundingClientRect();
        const selRect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
        const saveBtn = document
          .querySelector('[data-highlight-popover="true"] button[aria-label="Save Highlight"]')!
          .getBoundingClientRect();
        return {
          inVw:
            pop.left >= 0 &&
            pop.right <= window.innerWidth &&
            pop.top >= 0 &&
            pop.bottom <= window.innerHeight,
          overlapsSelection: !(
            pop.bottom <= selRect.top + 1 || pop.top >= selRect.bottom - 1
          ),
          touchTargetHeight: saveBtn.height,
        };
      });
      expect(geo.inVw, `popover inside viewport ${vp.width}x${vp.height}`).toBe(true);
      expect(geo.overlapsSelection, `no overlap at ${vp.width}x${vp.height}`).toBe(false);
      expect(geo.touchTargetHeight, `44px target at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(43.5);

      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
    }
  });
});
