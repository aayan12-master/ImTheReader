import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

interface IndexedBookRecord {
  id: string;
  title: string;
  progress: { percentage: number; page?: number; cfi?: string; chapterIndex?: number };
}

function escapeXml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildEpubBuffer(title: string, chapters = 4): Promise<Buffer> {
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
      { length: 160 },
      (_, k) =>
        `Sentence ${k + 1} of chapter ${idx + 1} verifies smooth page turning and gesture coordination.`
    ).join(' ')}</p>`,
  }));

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="b"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="b">urn:uuid:step6-epub</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:creator>Editorial Press</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>${sections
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

function buildTxtBuffer(): Buffer {
  const parts: string[] = [];
  for (let c = 1; c <= 3; c++) {
    parts.push(`Chapter ${c}: Smooth Turn Section ${c}`);
    for (let p = 1; p <= 80; p++) {
      parts.push(
        `Section ${c} passage ${p} checks calm GPU-composited turns, axis-locked swipes, and stable reading progress across viewports.`
      );
    }
  }
  return Buffer.from(parts.join('\n\n'), 'utf8');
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

async function getEpubScrollLeft(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.querySelector('.epub-container') as HTMLElement | null;
    return Math.round(el?.scrollLeft ?? 0);
  });
}

async function getEpubPageStep(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.querySelector('.epub-container') as HTMLElement | null;
    return Math.round(el?.offsetWidth ?? 0);
  });
}

async function dispatchIframeSwipe(
  page: Page,
  startX: number,
  startY: number,
  midX: number,
  midY: number,
  endX: number,
  endY: number
) {
  await page.evaluate(
    ({ startX, startY, midX, midY, endX, endY }) => {
      const doc = document.querySelector('iframe')?.contentDocument;
      const body = doc?.body;
      if (!doc || !body) return;
      const mkTouch = (x: number, y: number) =>
        new Touch({
          identifier: 1,
          target: body,
          clientX: x,
          clientY: y,
          pageX: x,
          pageY: y,
        });
      body.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          pointerId: 1,
          isPrimary: true,
          clientX: startX,
          clientY: startY,
        })
      );
      body.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          cancelable: true,
          touches: [mkTouch(startX, startY)],
          changedTouches: [mkTouch(startX, startY)],
        })
      );
      // Simulate real mobile browsers canceling pointer stream under touch-action: pan-y
      body.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          pointerType: 'touch',
          pointerId: 1,
        })
      );
      body.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [mkTouch(midX, midY)],
          changedTouches: [mkTouch(midX, midY)],
        })
      );
      body.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [mkTouch(endX, endY)],
          changedTouches: [mkTouch(endX, endY)],
        })
      );
      body.dispatchEvent(
        new TouchEvent('touchend', {
          bubbles: true,
          cancelable: true,
          touches: [],
          changedTouches: [mkTouch(endX, endY)],
        })
      );
      body.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'touch',
          pointerId: 1,
          clientX: endX,
          clientY: endY,
        })
      );
    },
    { startX, startY, midX, midY, endX, endY }
  );
}

async function dispatchTxtSwipe(
  page: Page,
  startX: number,
  startY: number,
  midX: number,
  midY: number,
  endX: number,
  endY: number
) {
  await page.evaluate(
    ({ startX, startY, midX, midY, endX, endY }) => {
      const target = document.querySelector('[data-para-index]')?.parentElement?.parentElement;
      if (!target) return;
      const mkTouch = (x: number, y: number) =>
        new Touch({
          identifier: 2,
          target,
          clientX: x,
          clientY: y,
          pageX: x,
          pageY: y,
        });
      target.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          pointerId: 2,
          isPrimary: true,
          clientX: startX,
          clientY: startY,
        })
      );
      target.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          cancelable: true,
          touches: [mkTouch(startX, startY)],
          changedTouches: [mkTouch(startX, startY)],
        })
      );
      target.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [mkTouch(midX, midY)],
          changedTouches: [mkTouch(midX, midY)],
        })
      );
      target.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [mkTouch(endX, endY)],
          changedTouches: [mkTouch(endX, endY)],
        })
      );
      target.dispatchEvent(
        new TouchEvent('touchend', {
          bubbles: true,
          cancelable: true,
          touches: [],
          changedTouches: [mkTouch(endX, endY)],
        })
      );
      target.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'touch',
          pointerId: 2,
          clientX: endX,
          clientY: endY,
        })
      );
    },
    { startX, startY, midX, midY, endX, endY }
  );
}

test.describe('Step 6 — Smooth Page Turning & Gesture Coordination', () => {
  test.setTimeout(90_000);

  test('EPUB coordinates keyboard, mobile swipes, rapid turns, repeat throttling, scroll/selection guards, progress, fullscreen, and Reader Panel', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const buf = await buildEpubBuffer('Step 6 Smooth EPUB', 4);
    const bookId = await importAndOpenFirstBook(page, {
      name: 'step6-smooth.epub',
      mimeType: 'application/epub+zip',
      buffer: buf,
    });

    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(450);

    // 1. Animation starts synchronously alongside keyboard turn (no post-jump flash gap)
    const timing = await page.evaluate(() => {
      return new Promise<{ animStartedAt: number | null; scrollChangedAt: number | null }>((resolve) => {
        const scroller = document.querySelector('.epub-container') as HTMLElement | null;
        const startScroll = scroller?.scrollLeft ?? 0;
        const t0 = performance.now();
        let animStartedAt: number | null = null;
        let scrollChangedAt: number | null = null;
        const mo = new MutationObserver(() => {
          if (animStartedAt === null && document.querySelector('[data-page-turn="next"]')) {
            animStartedAt = performance.now() - t0;
          }
        });
        mo.observe(document.body, {
          subtree: true,
          attributes: true,
          attributeFilter: ['data-page-turn'],
        });
        let frames = 0;
        const poll = () => {
          frames += 1;
          if (scrollChangedAt === null && scroller && scroller.scrollLeft !== startScroll) {
            scrollChangedAt = performance.now() - t0;
          }
          if (animStartedAt === null && document.querySelector('[data-page-turn="next"]')) {
            animStartedAt = performance.now() - t0;
          }
          if ((animStartedAt !== null && scrollChangedAt !== null) || frames > 60) {
            mo.disconnect();
            resolve({ animStartedAt, scrollChangedAt });
            return;
          }
          requestAnimationFrame(poll);
        };
        requestAnimationFrame(poll);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      });
    });
    expect(timing.animStartedAt).not.toBeNull();
    expect(timing.scrollChangedAt).not.toBeNull();
    expect(timing.animStartedAt!).toBeLessThanOrEqual(timing.scrollChangedAt!);
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1000 });

    const scrollAfter1 = await getEpubScrollLeft(page);
    expect(scrollAfter1).toBeGreaterThan(0);

    // Return to page 0 then verify 3 rapid distinct ArrowRight presses advance 3 steps cleanly
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => getEpubScrollLeft(page)).toBe(0);
    await page.waitForTimeout(100);

    const stepSize = await getEpubPageStep(page);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect
      .poll(() => getEpubScrollLeft(page))
      .toBeGreaterThanOrEqual(stepSize * 2);
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // 2. Auto-repeat flood (6 repeat=true events within 1 tick) is throttled to 1 turn
    const beforeRepeatScroll = await getEpubScrollLeft(page);
    await page.evaluate(() => {
      const doc = document.querySelector('iframe')?.contentDocument;
      for (let i = 0; i < 6; i++) {
        doc?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowRight',
            repeat: true,
            bubbles: true,
            cancelable: true,
          })
        );
      }
    });
    await page.waitForTimeout(250);
    const afterRepeatScroll = await getEpubScrollLeft(page);
    expect(afterRepeatScroll).toBeGreaterThan(beforeRepeatScroll);
    expect(afterRepeatScroll - beforeRepeatScroll).toBeLessThan(stepSize * 2);

    // 3. Mobile viewport: combined pointer+touch swipe emits exactly ONE turn & switches cleanly with keyboard
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(350);

    const beforeSwipe = await getEpubScrollLeft(page);
    const mobileStep = await getEpubPageStep(page);
    await dispatchIframeSwipe(page, 310, 420, 220, 422, 130, 424);
    await expect.poll(() => getEpubScrollLeft(page)).toBeGreaterThan(beforeSwipe);
    await page.waitForTimeout(250);
    const afterSwipe = await getEpubScrollLeft(page);
    // Exactly one page turn (never doubled by pointerup + touchend)
    expect(afterSwipe - beforeSwipe).toBeLessThan(mobileStep * 1.6);

    // Rapid repeated swipes advance cleanly with no stuck transition
    await dispatchIframeSwipe(page, 310, 420, 220, 422, 130, 424);
    await page.waitForTimeout(60);
    await dispatchIframeSwipe(page, 310, 420, 220, 422, 130, 424);
    await expect.poll(() => getEpubScrollLeft(page)).toBeGreaterThan(afterSwipe);
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // Switch quickly between keyboard and touch
    const beforeMix = await getEpubScrollLeft(page);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => getEpubScrollLeft(page)).toBeLessThan(beforeMix);
    const afterMixKey = await getEpubScrollLeft(page);
    await dispatchIframeSwipe(page, 120, 420, 220, 422, 310, 424);
    await expect.poll(() => getEpubScrollLeft(page)).toBeLessThan(afterMixKey);

    // 4. Vertical scroll & vertical-first curved drag do NOT trigger page turn
    const beforeVert = await getEpubScrollLeft(page);
    await dispatchIframeSwipe(page, 200, 520, 202, 470, 70, 430);
    await page.waitForTimeout(180);
    expect(await getEpubScrollLeft(page)).toBe(beforeVert);

    // 5. Active text selection blocks horizontal swipe
    await page.evaluate(() => {
      const doc = document.querySelector('iframe')?.contentDocument;
      const p = doc?.querySelector('p');
      if (!doc || !p?.firstChild) return;
      const range = doc.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, Math.min(18, (p.textContent ?? '').length));
      const sel = doc.defaultView?.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await dispatchIframeSwipe(page, 310, 420, 210, 420, 110, 420);
    await page.waitForTimeout(180);
    expect(await getEpubScrollLeft(page)).toBe(beforeVert);
    await page.evaluate(() => {
      document.querySelector('iframe')?.contentDocument?.defaultView?.getSelection()?.removeAllRanges();
    });

    // 6. Progress persists accurately after multiple turns
    await page.waitForTimeout(450);
    await expect
      .poll(async () => (await readBooks(page)).find((b) => b.id === bookId)?.progress.percentage ?? 0)
      .toBeGreaterThan(0);

    // 7. No regression in Reader Panel TOC navigation or F11-like fullscreen resize
    const tocBtn = page.getByRole('button', { name: 'Table of contents' });
    if (!(await tocBtn.isVisible().catch(() => false))) {
      await page.keyboard.press('t');
    }
    await expect(tocBtn).toBeVisible();
    await tocBtn.click();
    const panel = page.locator('[data-reader-panel]');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: /Chapter 3/i }).click();
    await expect(panel).toBeHidden();
    const getIframeHeading = () =>
      page.evaluate(
        () =>
          document.querySelector('iframe')?.contentDocument?.querySelector('h1')?.textContent?.trim() ??
          ''
      );
    await expect.poll(getIframeHeading).toContain('Chapter 3');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    await expect.poll(getIframeHeading).toContain('Chapter 3');
  });

  test('TXT coordinates keyboard, mobile swipes, rapid turns, repeat throttling, curved vertical scroll guard, selection guard, progress, and Reader Panel', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await clearStorage(page);
    await page.reload();

    const bookId = await importAndOpenFirstBook(page, {
      name: 'step6-smooth.txt',
      mimeType: 'text/plain',
      buffer: buildTxtBuffer(),
    });

    await expect(page.getByText(/1\/(?:[2-9]\d*|\d{2,})/).first()).toBeVisible({ timeout: 15_000 });

    // 1. Rapid distinct keyboard presses advance exactly 3 pages cleanly
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText(/4\/\d+/).first()).toBeVisible();
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // 2. Auto-repeat flood (6 repeat=true events in 1 tick) is throttled to 1 page turn
    await page.evaluate(() => {
      for (let i = 0; i < 6; i++) {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowRight',
            repeat: true,
            bubbles: true,
            cancelable: true,
          })
        );
      }
    });
    await expect(page.getByText(/5\/\d+/).first()).toBeVisible();
    await page.waitForTimeout(180);
    await expect(page.getByText(/5\/\d+/).first()).toBeVisible();

    // 3. Mobile viewport: combined pointer+touch swipe emits exactly ONE turn
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    const getPageLabel = async () =>
      ((await page.locator('footer').textContent()) ?? '').match(/(\d+)\/(\d+)/);

    const before = await getPageLabel();
    expect(before).not.toBeNull();
    const startPage = Number(before![1]);

    await dispatchTxtSwipe(page, 310, 420, 210, 422, 120, 424);
    await expect.poll(async () => Number((await getPageLabel())?.[1] ?? 0)).toBe(startPage + 1);

    // 4. Rapid repeated swipes + switching between swipe and keyboard
    await dispatchTxtSwipe(page, 310, 420, 210, 422, 120, 424);
    await page.waitForTimeout(40);
    await dispatchTxtSwipe(page, 310, 420, 210, 422, 120, 424);
    await expect.poll(async () => Number((await getPageLabel())?.[1] ?? 0)).toBe(startPage + 3);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => Number((await getPageLabel())?.[1] ?? 0)).toBe(startPage + 2);
    await dispatchTxtSwipe(page, 120, 420, 210, 422, 310, 424);
    await expect.poll(async () => Number((await getPageLabel())?.[1] ?? 0)).toBe(startPage + 1);
    await expect(page.locator('[data-page-turn]')).toHaveCount(0, { timeout: 1200 });

    // 5. Vertical-first curved drag does NOT trigger page turn
    await dispatchTxtSwipe(page, 200, 520, 202, 470, 70, 430);
    await page.waitForTimeout(160);
    expect(Number((await getPageLabel())?.[1] ?? 0)).toBe(startPage + 1);

    // 6. Active text selection blocks horizontal swipe
    await page.evaluate(() => {
      const p = document.querySelector('[data-para-index]');
      if (!p?.firstChild) return;
      const range = document.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, Math.min(20, (p.textContent ?? '').length));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await dispatchTxtSwipe(page, 310, 420, 210, 420, 110, 420);
    await page.waitForTimeout(160);
    expect(Number((await getPageLabel())?.[1] ?? 0)).toBe(startPage + 1);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // 7. Persisted progress updates & Reader Panel chapter jump still works
    await page.waitForTimeout(450);
    await expect
      .poll(async () => (await readBooks(page)).find((b) => b.id === bookId)?.progress.percentage ?? 0)
      .toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: /Chapter 2/i }).click();
    await expect(panel).toBeHidden();
    await expect.poll(() => page.locator('body').textContent() ?? '').toContain('Chapter 2: Smooth Turn Section 2');
  });
});
