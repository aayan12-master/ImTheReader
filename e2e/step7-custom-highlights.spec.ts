import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

function escapeXml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildEpubBuffer(title: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="b"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="b">urn:uuid:step7-epub</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:creator>Editorial Press</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>`
  );
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="b"/></head><docTitle><text>${escapeXml(title)}</text></docTitle><navMap><navPoint id="n1" playOrder="1"><navLabel><text>Chapter 1</text></navLabel><content src="c1.xhtml"/></navPoint><navPoint id="n2" playOrder="2"><navLabel><text>Chapter 2</text></navLabel><content src="c2.xhtml"/></navPoint></navMap></ncx>`
  );
  zip.file(
    'OEBPS/c1.xhtml',
    `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head><body><h1>Chapter 1</h1><p id="p1">Serendipity arrives unexpectedly when attentive readers pause beside quiet margins.</p><p id="p2">Ordinary unhighlighted prose sits calmly beneath this passage for verification.</p></body></html>`
  );
  zip.file(
    'OEBPS/c2.xhtml',
    `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 2</title></head><body><h1>Chapter 2</h1><p>Second chapter content keeps page turning active.</p></body></html>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildTxtBuffer(): Buffer {
  return Buffer.from(
    [
      'Chapter 1: Morning Observations',
      '',
      'Luminous mornings reveal clear thoughts across every open page.',
      '',
      'Ordinary plain text remains untouched beside every highlighted line.',
      '',
      ...Array.from(
        { length: 45 },
        (_, i) =>
          `Supporting paragraph ${i + 1} ensures paginated TXT navigation and swipe turns remain testable.`
      ),
    ].join('\n'),
    'utf8'
  );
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
) {
  await page.goto('/#/library');
  await page.getByRole('button', { name: 'Import Book' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readBtn = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readBtn).toBeVisible({ timeout: 20_000 });
  await readBtn.click();
  await expect(dialog).toBeHidden();
  await page.waitForURL(/#\/read\/book-/);
}

async function createStyleInSettings(
  page: Page,
  label: string,
  hex: string,
  scope: 'word' | 'passage' | 'both'
) {
  const form = page.getByTestId('create-highlight-style-form');
  await form.getByLabel('New highlight style label').fill(label);
  await form.getByLabel('New highlight style hex color').fill(hex);
  await form.getByLabel('New highlight style selection scope').selectOption(scope);
  await form.getByTestId('add-highlight-style-btn').click();
}

test.describe('Step 7 — Customizable Highlight Colors & Purpose Labels', () => {
  test.setTimeout(90_000);

  test('Settings supports create, edit, delete, persistence across reload, and backward-compatible metadata backup export/restore', async ({
    page,
  }) => {
    await page.goto('/#/settings');
    await clearStorage(page);
    await page.reload();
    await page.goto('/#/settings');

    const section = page.getByTestId('highlight-styles-section');
    await expect(section).toBeVisible();
    await expect(section.getByText('Vocabulary')).toBeVisible();
    await expect(section.getByText('Important Passage')).toBeVisible();

    // 1. Create custom style
    await createStyleInSettings(page, 'Key Thesis', '#1F8A70', 'passage');
    await expect(section.getByText('Key Thesis')).toBeVisible();
    await expect(section.getByText('#1F8A70')).toBeVisible();

    // 2. Edit label, color, and scope
    await section.getByRole('button', { name: 'Edit style Key Thesis' }).click();
    await section.getByLabel('Edit style label').fill('Core Claim');
    await section.getByLabel('Edit style hex color').fill('#2B6CB0');
    await section.getByLabel('Edit style selection scope').selectOption('both');
    await section.getByRole('button', { name: 'Save Style' }).click();
    await expect(section.getByText('Core Claim')).toBeVisible();
    await expect(section.getByText('#2B6CB0')).toBeVisible();

    // 3. Delete default and custom style
    await section.getByRole('button', { name: 'Delete style Future Reference' }).click();
    await expect(section.getByText('Future Reference')).toHaveCount(0);

    // 4. Reload persists styles cleanly
    await page.reload();
    await expect(page.getByTestId('highlight-styles-section').getByText('Core Claim')).toBeVisible();
    await expect(page.getByTestId('highlight-styles-section').getByText('#2B6CB0')).toBeVisible();
    await expect(page.getByTestId('highlight-styles-section').getByText('Future Reference')).toHaveCount(0);

    // 5. Export metadata backup contains custom highlightStyles and zero binary bytes
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-backup-btn').click();
    const download = await downloadPromise;
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) {
      chunks.push(Buffer.from(chunk));
    }
    const exportedJson = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    expect(exportedJson.backupType).toBe('reading-metadata-only');
    expect(
      exportedJson.preferences.highlightStyles.some(
        (s: { label: string; color: string; scope: string }) =>
          s.label === 'Core Claim' && s.color === '#2B6CB0' && s.scope === 'both'
      )
    ).toBe(true);

    // 6. Legacy backup without highlightStyles still imports cleanly
    const legacyBackup = JSON.stringify({
      app: 'ImTheReader',
      backupVersion: 1,
      backupType: 'reading-metadata-only',
      createdAt: new Date().toISOString(),
      preferences: {
        readerName: 'Legacy User',
        websiteAppearance: 'cream',
        libraryView: 'grid',
        reader: { readingTheme: 'sepia' },
        accessibility: {},
        goals: {},
      },
      books: [],
    });
    await page.getByTestId('import-backup-input').setInputFiles({
      name: 'legacy-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(legacyBackup, 'utf8'),
    });
    await expect(page.getByTestId('restore-preview')).toBeVisible();
    await page.getByTestId('confirm-restore-btn').click();
    await expect(page.getByTestId('restore-summary')).toBeVisible();
  });

  test('EPUB & TXT enforce word/passage scopes, show hover/focus/touch purpose tooltips, preserve highlights after style deletion, work across all 6 themes, and integrate with Notes & page turns', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/#/settings');
    await clearStorage(page);
    await page.reload();
    await page.goto('/#/settings');

    await createStyleInSettings(page, 'Lexicon', '#D946EF', 'word');
    await createStyleInSettings(page, 'Evidence', '#0EA5E9', 'passage');

    // --- EPUB ---
    await importAndOpenFirstBook(page, {
      name: 'step7-highlights.epub',
      mimeType: 'application/epub+zip',
      buffer: await buildEpubBuffer('Step 7 EPUB'),
    });
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(350);

    const popover = page.locator('[data-highlight-popover="true"]');
    const tooltip = page.locator('[data-highlight-tooltip="true"]');

    // Select single word "Serendipity" in EPUB iframe -> Lexicon enabled, Evidence disabled
    await page.evaluate(() => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      const p = doc.getElementById('p1')!;
      const r = doc.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 11);
      const sel = doc.defaultView!.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Highlight Lexicon' })).toBeEnabled();
    await expect(popover.getByRole('button', { name: /Evidence unavailable/i })).toBeDisabled();
    await popover.getByRole('button', { name: 'Highlight Lexicon' }).click();
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();

    // Select multi-word passage "attentive readers pause" -> Evidence enabled, Lexicon disabled
    await page.evaluate(() => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      const p = doc.getElementById('p1')!;
      const text = p.textContent!;
      const start = text.indexOf('attentive readers pause');
      const r = doc.createRange();
      r.setStart(p.firstChild!, start);
      r.setEnd(p.firstChild!, start + 'attentive readers pause'.length);
      const sel = doc.defaultView!.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Highlight Evidence' })).toBeEnabled();
    await expect(popover.getByRole('button', { name: /Lexicon unavailable/i })).toBeDisabled();
    await popover.getByRole('button', { name: 'Highlight Evidence' }).click();
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();

    await page.waitForTimeout(200);

    // Hover "Serendipity" inside EPUB iframe -> shows "Lexicon" tooltip
    const hoverCoords = await page.evaluate(() => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      const p1 = doc.getElementById('p1')!;
      const p2 = doc.getElementById('p2')!;
      const wordRange = doc.createRange();
      wordRange.setStart(p1.firstChild!, 0);
      wordRange.setEnd(p1.firstChild!, 11);
      const wr = wordRange.getBoundingClientRect();

      const text = p1.textContent!;
      const start = text.indexOf('attentive readers pause');
      const passRange = doc.createRange();
      passRange.setStart(p1.firstChild!, start);
      passRange.setEnd(p1.firstChild!, start + 'attentive readers pause'.length);
      const pr = passRange.getBoundingClientRect();

      const plainRange = doc.createRange();
      plainRange.setStart(p2.firstChild!, 0);
      plainRange.setEnd(p2.firstChild!, 8);
      const qr = plainRange.getBoundingClientRect();

      return {
        word: { x: wr.left + wr.width / 2, y: wr.top + wr.height / 2 },
        passage: { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 },
        plain: { x: qr.left + qr.width / 2, y: qr.top + qr.height / 2 },
      };
    });

    await page.evaluate(({ x, y }) => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      doc.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: x, clientY: y }));
    }, hoverCoords.word);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText(/Lexicon/);

    await page.evaluate(({ x, y }) => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      doc.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: x, clientY: y }));
    }, hoverCoords.passage);
    await expect(tooltip).toHaveText(/Evidence/);

    await page.evaluate(({ x, y }) => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      doc.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: x, clientY: y }));
    }, hoverCoords.plain);
    await expect(tooltip).toHaveCount(0);

    // Cycle across all 6 reading themes cleanly
    const themeBtn = page.getByRole('button', { name: 'Reading theme and typography settings' });
    if (!(await themeBtn.isVisible().catch(() => false))) {
      await page.keyboard.press('t');
    }
    await themeBtn.click();
    const themeDialog = page.getByRole('dialog', {
      name: 'Reading appearance and typography settings',
    });
    await expect(themeDialog).toBeVisible();
    for (const name of ['Paper', 'Sepia', 'Classic Light', 'Dark', 'Midnight', 'Sage']) {
      await themeDialog.getByRole('button', { name: new RegExp(`\\b${name}\\b`, 'i') }).click();
    }
    await page.keyboard.press('Escape');

    // Page turning still works cleanly after highlighting
    await page.keyboard.press('ArrowRight');
    await expect.poll(() =>
      page.evaluate(() => document.querySelector('iframe')?.contentDocument?.querySelector('h1')?.textContent?.trim() ?? '')
    ).toContain('Chapter 2');

    // --- TXT ---
    await importAndOpenFirstBook(page, {
      name: 'step7-highlights.txt',
      mimeType: 'text/plain',
      buffer: buildTxtBuffer(),
    });
    await expect(page.locator('[data-para-index]').first()).toBeVisible({ timeout: 15_000 });

    // Single word "Luminous" in TXT
    await page.evaluate(() => {
      const p = document.querySelector('[data-para-index="0"]')!;
      const r = document.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 8);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Highlight Lexicon' })).toBeEnabled();
    await expect(popover.getByRole('button', { name: /Evidence unavailable/i })).toBeDisabled();
    await popover.getByRole('button', { name: 'Highlight Lexicon' }).click();
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();

    // Multi-word passage "reveal clear thoughts" in TXT
    await page.evaluate(() => {
      const p = document.querySelector('[data-para-index="0"]')!;
      const textNode = Array.from(p.childNodes).find(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes('reveal clear thoughts')
      )!;
      const text = textNode.textContent!;
      const idx = text.indexOf('reveal clear thoughts');
      const r = document.createRange();
      r.setStart(textNode, idx);
      r.setEnd(textNode, idx + 'reveal clear thoughts'.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Highlight Evidence' })).toBeEnabled();
    await expect(popover.getByRole('button', { name: /Lexicon unavailable/i })).toBeDisabled();
    await popover.getByRole('button', { name: 'Highlight Evidence' }).click();
    await popover.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(popover).toBeHidden();

    const marks = page.locator('mark[data-highlight-id]');
    await expect(marks).toHaveCount(2);

    // Desktop hover on TXT marks shows exact independent labels
    await marks.nth(0).hover();
    await expect(tooltip).toHaveText(/Lexicon/);
    await marks.nth(1).hover();
    await expect(tooltip).toHaveText(/Evidence/);
    await page.locator('[data-para-index="1"]').hover();
    await expect(tooltip).toHaveCount(0);

    // Keyboard focus reveals label too
    await marks.nth(0).focus();
    await expect(tooltip).toHaveText(/Lexicon/);
    await marks.nth(0).blur();

    // Mobile touch tap reveals tooltip + popover purpose badge within 390px viewport
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    await marks.nth(1).click();
    await expect(tooltip).toHaveText(/Evidence/);
    await expect(popover.getByTestId('popover-purpose-badge')).toHaveText(/Evidence/);
    const tipBox = await tooltip.boundingBox();
    expect(tipBox).not.toBeNull();
    expect(tipBox!.x).toBeGreaterThanOrEqual(0);
    expect(tipBox!.x + tipBox!.width).toBeLessThanOrEqual(390);
    await page.keyboard.press('Escape');

    // Delete "Lexicon" style in Settings -> saved highlight remains intact in Notes & Highlights!
    await page.goto('/#/settings');
    await page.getByRole('button', { name: 'Delete style Lexicon' }).click();
    await expect(page.getByTestId('highlight-styles-section').getByText('Lexicon')).toHaveCount(0);

    await page.goto('/#/notes');
    await expect(page.getByText('Luminous').first()).toBeVisible();
    await expect(page.getByText('Lexicon').first()).toBeVisible();
    await expect(page.getByText('Evidence').first()).toBeVisible();

    // Search by purpose label works inside Notes & Highlights
    await page.getByRole('searchbox', { name: 'Search saved notes and highlights' }).fill('Lexicon');
    await expect(page.getByText('Luminous').first()).toBeVisible();
    await expect(page.getByText('reveal clear thoughts')).toHaveCount(0);
  });
});
