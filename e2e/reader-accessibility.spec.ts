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

/**
 * Builds an EPUB containing publisher CSS that mimics low-contrast light-grey summary boxes
 * with nearly-white inline text (`#fafafa` on `#e5e5e5`), <details><summary>, links,
 * and Malayalam multiline paragraphs.
 */
async function buildContrastAuditEpub(): Promise<BinaryPayload['buffer']> {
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

  zip.file(
    'OEBPS/styles.css',
    `
    .chapter-summary { background-color: #e5e5e5; color: #f8f8f8; padding: 14px; border: 1px solid #d4d4d4; }
    .chapter-summary span, .chapter-summary p { color: #f5f5f5; }
    details.note-box, summary.note-title { background: #eeeeee; color: #efefef; }
    `
  );

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body>
    <p class="chapter-kicker">Part One</p>
    <h1>Chapter 1: Contrast Audit</h1>
    <div id="summary-card" class="chapter-summary" style="background-color: #e5e5e5; color: #ffffff;">
      <h3>Chapter Summary</h3>
      <p id="summary-body" style="color: #fafafa;"><span>Key takeaways:</span> theme styling must override light-grey publisher callout backgrounds and pale inline text across light and dark reading themes.</p>
    </div>
    <details id="summary-details" open="open" class="note-box">
      <summary id="details-summary" class="note-title">Section Recap</summary>
      <p>Expanded summary copy inside details element.</p>
    </details>
    <p id="main-prose">Normal reading prose sits comfortably in the reading pane with an <a id="sample-link" href="#summary-card">internal reference link</a>.</p>
    <p id="malayalam-prose">മലയാളം വായനാ ഖണ്ഡിക: തിരക്കില്ലാത്ത വായനയ്ക്കിടെ മഴയുടെ ശബ്ദം ജനാലയ്ക്കരികിൽ ശാന്തമായി ഒഴുകിക്കൊണ്ടിരുന്നു. Multilingual contrast verification.</p>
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
        <li><a href="ch1.xhtml">Chapter 1: Contrast Audit</a></li>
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
    <dc:identifier id="uid">imthereader-a11y-audit-epub</dc:identifier>
    <dc:title>Accessibility Audit Edition</dc:title>
    <dc:creator>Audit Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles.css" media-type="text/css"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`
  );

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return getNodeBuffer().from(uint8);
}

function buildAuditTxtBuffer(): BinaryPayload['buffer'] {
  const prose =
    `Chapter 1: Dawn Over the Harbor\n\n` +
    `Steady literary TXT prose in calm typography with plenty of breathing room.\n\n` +
    `മലയാളം വായനാ ഖണ്ഡിക: സായാഹ്നത്തിലെ മഴയിൽ ജനാലയ്ക്കരികെ വിളക്ക് തെളിഞ്ഞുനിൽക്കുമ്പോൾ അക്ഷരങ്ങൾ തെളിമയോടെ വായിക്കാൻ സാധിക്കുന്നു.\n`;
  return getNodeBuffer().from(prose, 'utf8');
}

async function importAndOpen(
  page: Page,
  file: { name: string; mimeType: string; buffer: BinaryPayload['buffer'] },
  expectIframe: boolean
) {
  await page.goto('/#/library');
  await page.getByRole('button', { name: /Import/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  const readNow = dialog.getByRole('button', { name: 'Read now' }).first();
  await expect(readNow).toBeVisible({ timeout: 20_000 });
  await readNow.click();
  if (expectIframe) {
    await expect(page.locator('iframe').first()).toBeVisible({ timeout: 15_000 });
    await expect(
      page.frameLocator('iframe').first().locator('#summary-body')
    ).toBeVisible({ timeout: 15_000 });
  } else {
    await expect(page.locator('p[data-para-index]').first()).toBeVisible({
      timeout: 15_000,
    });
  }
}

test.describe('Reader Accessibility & Comfort Audit (Step 1)', () => {
  test('EPUB: chapter summary boxes, Malayalam prose, highlights, and controls pass WCAG AA contrast across all 6 reading themes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await importAndOpen(
      page,
      {
        name: 'contrast-audit.epub',
        mimeType: 'application/epub+zip',
        buffer: await buildContrastAuditEpub(),
      },
      true
    );

    const frame = page.frameLocator('iframe').first();

    // Create a saved highlight on #main-prose to inspect selection vs highlight distinction
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      const p = doc.getElementById('main-prose')!;
      const r = doc.createRange();
      r.setStart(p.firstChild!, 0);
      r.setEnd(p.firstChild!, 26);
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
      doc.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(page.locator('[data-highlight-popover="true"]')).toBeVisible({
      timeout: 2000,
    });
    await page.getByRole('button', { name: 'Save Highlight' }).click();
    await expect(page.locator('g.imthereader-hl rect').first()).toBeVisible();

    const themeNames = [
      'Paper',
      'Sepia',
      'Classic Light',
      'Dark',
      'Midnight',
      'Sage',
    ];

    for (const themeName of themeNames) {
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
      await page.getByRole('button', { name: `Aa ${themeName}` }).click();
      await expect(
        page.getByRole('button', { name: `Aa ${themeName}` })
      ).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: 'Done' }).click();

      // Verify computed WCAG AA contrast ratios directly in the live EPUB iframe & chrome
      const audit = await page.evaluate(() => {
        function parseRgb(str: string): [number, number, number] {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
        }
        function effectiveBg(el: Element, win: Window): [number, number, number] {
          let cur: Element | null = el;
          while (cur) {
            const bg = win.getComputedStyle(cur).backgroundColor;
            const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
            if (m && (m[4] === undefined || parseFloat(m[4]) > 0.05)) {
              return [+m[1], +m[2], +m[3]];
            }
            cur = cur.parentElement;
          }
          return [0, 0, 0];
        }
        function lum([r, g, b]: [number, number, number]) {
          const f = (c: number) => {
            c /= 255;
            return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        }
        function cr(a: [number, number, number], b: [number, number, number]) {
          const l1 = lum(a);
          const l2 = lum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }

        const iframe = document.querySelector('iframe')!;
        const doc = iframe.contentDocument!;
        const win = iframe.contentWindow!;
        const bodyBg = effectiveBg(doc.body, win);
        const summaryBox = doc.getElementById('summary-card')!;
        const summaryBoxBg = effectiveBg(summaryBox, win);
        const summaryText = parseRgb(
          win.getComputedStyle(doc.getElementById('summary-body')!).color
        );
        const summarySpan = parseRgb(
          win.getComputedStyle(doc.querySelector('#summary-body span')!).color
        );
        const detailsSummaryBg = effectiveBg(
          doc.getElementById('details-summary')!,
          win
        );
        const detailsSummaryColor = parseRgb(
          win.getComputedStyle(doc.getElementById('details-summary')!).color
        );
        const mainText = parseRgb(
          win.getComputedStyle(doc.getElementById('main-prose')!).color
        );
        const malayalamText = parseRgb(
          win.getComputedStyle(doc.getElementById('malayalam-prose')!).color
        );
        const linkColor = parseRgb(
          win.getComputedStyle(doc.getElementById('sample-link')!).color
        );
        const footerEl = document.querySelector('[data-reader-toolbar="bottom"]')!;
        const footerBg = parseRgb(getComputedStyle(footerEl).backgroundColor);
        const footerSecondary = parseRgb(getComputedStyle(footerEl).color);

        return {
          summaryIsLightGrey:
            win.getComputedStyle(summaryBox).backgroundColor === 'rgb(229, 229, 229)',
          summaryContrast: Number(cr(summaryText, summaryBoxBg).toFixed(2)),
          summarySpanContrast: Number(cr(summarySpan, summaryBoxBg).toFixed(2)),
          detailsSummaryContrast: Number(
            cr(detailsSummaryColor, detailsSummaryBg).toFixed(2)
          ),
          proseContrast: Number(cr(mainText, bodyBg).toFixed(2)),
          malayalamContrast: Number(cr(malayalamText, bodyBg).toFixed(2)),
          linkContrast: Number(cr(linkColor, bodyBg).toFixed(2)),
          footerSecondaryContrast: Number(cr(footerSecondary, footerBg).toFixed(2)),
        };
      });

      if (themeName === 'Paper' || themeName === 'Dark') {
        console.log(`[a11y] ${themeName}:`, JSON.stringify(audit));
      }
      expect(audit.summaryIsLightGrey, `${themeName} summary box grey`).toBe(false);
      expect(audit.summaryContrast, `${themeName} summary`).toBeGreaterThanOrEqual(4.5);
      expect(audit.summarySpanContrast, `${themeName} summary span`).toBeGreaterThanOrEqual(4.5);
      expect(audit.detailsSummaryContrast, `${themeName} <summary>`).toBeGreaterThanOrEqual(4.5);
      expect(audit.proseContrast, `${themeName} prose`).toBeGreaterThanOrEqual(7);
      expect(audit.malayalamContrast, `${themeName} malayalam`).toBeGreaterThanOrEqual(7);
      expect(audit.linkContrast, `${themeName} link`).toBeGreaterThanOrEqual(4.5);
      expect(audit.footerSecondaryContrast, `${themeName} footer`).toBeGreaterThanOrEqual(4.5);
    }

    await expect(frame.locator('#malayalam-prose')).toBeVisible();

    // Verify Reader Sidebar accessible states & keyboard focus ring
    if (
      !(await page.getByRole('button', { name: 'Table of contents' }).isVisible())
    ) {
      await page.keyboard.press('t');
    }
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const panel = page.locator('[data-reader-panel]');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Contents' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await panel.getByRole('button', { name: 'Notes' }).click();
    await expect(panel.getByRole('button', { name: 'Notes' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await panel.getByRole('button', { name: 'Notes' }).press('Tab');
    const focusStyle = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return { style: 'none', width: 0, matches: false };
      const cs = getComputedStyle(el);
      return {
        style: cs.outlineStyle,
        width: parseFloat(cs.outlineWidth) || 0,
        matches: el.matches(':focus-visible'),
      };
    });
    expect(focusStyle.matches).toBe(true);
    expect(focusStyle.style).not.toBe('none');
    expect(focusStyle.width).toBeGreaterThanOrEqual(2);
    await page.getByRole('button', { name: 'Close reader panel' }).click();
  });

  test('TXT & Mobile viewports (320px, 360px, 375px, 390px, 412px, tablet): comfortable reading, zero overflow, accessible icons, and target sizes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await importAndOpen(
      page,
      {
        name: 'audit-malayalam.txt',
        mimeType: 'text/plain',
        buffer: buildAuditTxtBuffer(),
      },
      false
    );

    const viewports = [
      { width: 320, height: 568 },
      { width: 360, height: 740 },
      { width: 375, height: 667 },
      { width: 390, height: 844 },
      { width: 412, height: 915 },
      { width: 768, height: 1024 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      if (
        !(await page.getByRole('button', { name: 'Bookmark current location' }).isVisible())
      ) {
        await page.keyboard.press('t');
      }
      await page.waitForTimeout(120);

      const layout = await page.evaluate((vw) => {
        const docOverflow = document.documentElement.scrollWidth > vw + 1;
        const headerBtns = Array.from(
          document.querySelectorAll('[data-reader-toolbar="top"] button')
        ).filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const allLabeled = headerBtns.every(
          (b) =>
            Boolean(b.getAttribute('aria-label')?.trim()) ||
            Boolean(b.textContent?.trim())
        );
        const minHeightOk = headerBtns.every((b) => b.getBoundingClientRect().height >= 43.5);
        const minWidthOk =
          vw >= 390
            ? headerBtns.every((b) => b.getBoundingClientRect().width >= 43.5)
            : headerBtns.every((b) => b.getBoundingClientRect().width >= 39.5);
        const clippedBtns = headerBtns
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return r.left < 0 || r.right > vw + 1;
          })
          .map((b) => b.getAttribute('aria-label'));
        return { docOverflow, allLabeled, minHeightOk, minWidthOk, clippedBtns };
      }, vp.width);

      expect(layout.docOverflow, `overflow at ${vp.width}px`).toBe(false);
      expect(layout.allLabeled, `labels at ${vp.width}px`).toBe(true);
      expect(layout.minHeightOk, `44px button height at ${vp.width}px`).toBe(true);
      expect(layout.minWidthOk, `button width at ${vp.width}px`).toBe(true);
      expect(layout.clippedBtns, `clipped buttons at ${vp.width}px`).toEqual([]);
    }

    // Verify Malayalam TXT paragraph is readable with Dark theme switched on
    await page
      .getByRole('button', { name: 'Reading theme and typography settings' })
      .click();
    await page.getByRole('button', { name: 'Aa Dark' }).click();
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(
      page.locator('p[data-para-index]', { hasText: 'മലയാളം വായനാ ഖണ്ഡിക' })
    ).toBeVisible();
  });
});
