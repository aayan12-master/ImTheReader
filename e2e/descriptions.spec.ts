import { expect, test, type Page } from 'playwright/test';
import JSZip from 'jszip';

interface IndexedBookRecord {
  id: string;
  title: string;
  author: string;
  description: string;
  format: 'epub' | 'pdf' | 'txt';
  fileSize: number;
  sha256?: string;
  addedAt: number;
  lastOpenedAt?: number;
  progress: number;
  status: string;
  coverSvg: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapePdfString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

async function buildEpubBuffer(options: {
  id?: string;
  title: string;
  author: string;
  description?: string;
  sections: Array<{
    id: string;
    href: string;
    title: string;
    bodyHtml: string;
  }>;
}): Promise<Buffer> {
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

  const manifestItems = options.sections
    .map(
      (sec) =>
        `    <item id="${escapeXml(sec.id)}" href="${escapeXml(sec.href)}" media-type="application/xhtml+xml"/>`
    )
    .join('\n');

  const spineRefs = options.sections
    .map((sec) => `    <itemref idref="${escapeXml(sec.id)}"/>`)
    .join('\n');

  const descriptionTag = options.description
    ? `\n    <dc:description>${escapeXml(options.description)}</dc:description>`
    : '';

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(options.id ?? 'urn:uuid:11111111-2222-3333-4444-555555555555')}</dc:identifier>
    <dc:title>${escapeXml(options.title)}</dc:title>
    <dc:creator>${escapeXml(options.author)}</dc:creator>
    <dc:language>en</dc:language>${descriptionTag}
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
${manifestItems}
  </manifest>
  <spine toc="ncx">
${spineRefs}
  </spine>
</package>`
  );

  const navPoints = options.sections
    .map(
      (sec, idx) => `    <navPoint id="nav-${idx + 1}" playOrder="${idx + 1}">
      <navLabel><text>${escapeXml(sec.title)}</text></navLabel>
      <content src="${escapeXml(sec.href)}"/>
    </navPoint>`
    )
    .join('\n');

  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="bookid"/></head>
  <docTitle><text>${escapeXml(options.title)}</text></docTitle>
  <navMap>
${navPoints}
  </navMap>
</ncx>`
  );

  for (const sec of options.sections) {
    zip.file(
      `OEBPS/${sec.href}`,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>${escapeXml(sec.title)}</title></head>
  <body>
    ${sec.bodyHtml}
  </body>
</html>`
    );
  }

  return zip.generateAsync({ type: 'nodebuffer' });
}

interface PdfLineSpec {
  text: string;
  x?: number;
  y: number;
  fontSize?: number;
}

function buildPdfBuffer(options: {
  title: string;
  author?: string;
  subject?: string;
  pages: PdfLineSpec[][];
}): Buffer {
  const objects: string[] = [];
  const addObject = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const fontObjId = addObject(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  );

  const pageObjIds: number[] = [];
  const pagesPlaceholderId = addObject('');

  for (const pageLines of options.pages) {
    const ops = pageLines
      .map((line) => {
        const size = line.fontSize ?? 12;
        const x = line.x ?? 72;
        return `BT /F1 ${size} Tf 1 0 0 1 ${x} ${line.y} Tm (${escapePdfString(line.text)}) Tj ET`;
      })
      .join('\n');

    const streamBytes = Buffer.byteLength(ops, 'utf8');
    const contentId = addObject(
      `<< /Length ${streamBytes} >>\nstream\n${ops}\nendstream`
    );
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesPlaceholderId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageObjIds.push(pageId);
  }

  objects[pagesPlaceholderId - 1] = `<< /Type /Pages /Kids [${pageObjIds
    .map((id) => `${id} 0 R`)
    .join(' ')}] /Count ${pageObjIds.length} >>`;

  const catalogId = addObject(
    `<< /Type /Catalog /Pages ${pagesPlaceholderId} 0 R >>`
  );

  const infoParts = [`/Title (${escapePdfString(options.title)})`];
  if (options.author) {
    infoParts.push(`/Author (${escapePdfString(options.author)})`);
  }
  if (options.subject) {
    infoParts.push(`/Subject (${escapePdfString(options.subject)})`);
  }
  const infoId = addObject(`<< ${infoParts.join(' ')} >>`);

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(chunks[0], 'utf8');

  for (let i = 0; i < objects.length; i++) {
    offsets.push(cursor);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    cursor += Buffer.byteLength(entry, 'utf8');
  }

  const xrefOffset = cursor;
  chunks.push(`xref\n0 ${objects.length + 1}\n`);
  chunks.push('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  chunks.push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  return Buffer.from(chunks.join(''), 'utf8');
}

async function clearAppStorage(page: Page) {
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

async function importSingleFile(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer }
) {
  await page.getByRole('button', { name: 'Import Book' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(file);
  await expect(dialog.getByRole('button', { name: 'Read now' }).first()).toBeVisible({
    timeout: 20_000,
  });
  await dialog.getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog).toBeHidden();
}

async function readBooksFromIndexedDb(page: Page): Promise<IndexedBookRecord[]> {
  return page.evaluate(async () => {
    return new Promise<IndexedBookRecord[]>((resolve, reject) => {
      const req = indexedDB.open('imthereader-library', 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('books', 'readonly');
        const getAll = tx.objectStore('books').getAll();
        getAll.onsuccess = () => {
          db.close();
          resolve((getAll.result as IndexedBookRecord[]) ?? []);
        };
        getAll.onerror = () => {
          db.close();
          reject(getAll.error);
        };
      };
    });
  });
}

test.describe('Automatic Book Description Extraction', () => {
  test.setTimeout(90_000);

  test('EPUB with metadata description uses concise metadata and displays across Home, Library, and Book Details', async ({
    page,
  }) => {
    await page.goto('/');
    await clearAppStorage(page);
    await page.reload();

    const metaDescription =
      '<p>This natural history explores how rocky intertidal reefs shelter intricate ecosystems between rising and falling tides. Focusing on decades of coastal observation, the narrative connects barnacle colonies, kelp forests, and shifting Pacific currents.</p>';

    const epubBuffer = await buildEpubBuffer({
      id: 'urn:uuid:epub-with-meta',
      title: 'Intertidal Frontiers',
      author: 'Dr. Elena Rostova',
      description: metaDescription,
      sections: [
        {
          id: 'ch1',
          href: 'chapter1.xhtml',
          title: 'Chapter 1',
          bodyHtml:
            '<h1>Chapter 1</h1><p>This chapter prose differs from the publisher blurb in metadata.</p>',
        },
      ],
    });

    await importSingleFile(page, {
      name: 'intertidal-frontiers.epub',
      mimeType: 'application/epub+zip',
      buffer: epubBuffer,
    });

    const books = await readBooksFromIndexedDb(page);
    expect(books).toHaveLength(1);
    const saved = books[0];
    expect(saved.description).toContain('rocky intertidal reefs shelter intricate ecosystems');
    expect(saved.description).not.toContain('<p>');
    expect(saved.description).not.toContain('differs from the publisher blurb');

    // Home dashboard Continue Reading card
    await page.goto('/#/');
    await expect(
      page.getByText(/rocky intertidal reefs shelter intricate ecosystems/i)
    ).toBeVisible();

    // My Library List View
    await page.goto('/#/library');
    await page.getByRole('button', { name: 'List view' }).click();
    await expect(
      page.getByText(/rocky intertidal reefs shelter intricate ecosystems/i)
    ).toBeVisible();

    // Book Details page
    await page.goto(`/#/book/${saved.id}`);
    await expect(
      page.getByText(/rocky intertidal reefs shelter intricate ecosystems/i)
    ).toBeVisible();
  });

  test('EPUB without metadata description skips copyright/ToC front-matter and extracts opening prose', async ({
    page,
  }) => {
    await page.goto('/');
    await clearAppStorage(page);
    await page.reload();

    const epubBuffer = await buildEpubBuffer({
      id: 'urn:uuid:epub-without-meta',
      title: 'Timber and Brass',
      author: 'Julian Finch',
      sections: [
        {
          id: 'copyright',
          href: 'copyright.xhtml',
          title: 'Copyright',
          bodyHtml:
            '<p>Copyright © 2024 Northern Guild Press. All rights reserved.</p><p>ISBN 978-0-555000-42-1</p><p>Published in 2024 by Northern Guild Press</p>',
        },
        {
          id: 'toc',
          href: 'toc.xhtml',
          title: 'Contents',
          bodyHtml:
            '<nav><p>Chapter 1: Boatyards .......... 1</p><p>Chapter 2: Joinery .......... 18</p></nav>',
        },
        {
          id: 'chapter1',
          href: 'chapter1.xhtml',
          title: 'Chapter 1: Boatyards',
          bodyHtml:
            '<h1>Chapter 1</h1><p>Inside winter boatyards along the Kennebec River, traditional shipwrights still bend seasoned oak ribs over hand-built steam boxes. Each plank must follow the curve of the keel without relying on synthetic fillers or metal patches. Together these workshops preserve centuries of maritime carpentry for a new generation of builders.</p>',
        },
      ],
    });

    await importSingleFile(page, {
      name: 'timber-and-brass.epub',
      mimeType: 'application/epub+zip',
      buffer: epubBuffer,
    });

    const books = await readBooksFromIndexedDb(page);
    expect(books).toHaveLength(1);
    const desc = books[0].description;
    expect(desc).toContain('traditional shipwrights still bend seasoned oak ribs');
    expect(desc).not.toContain('Copyright');
    expect(desc).not.toContain('978-0-555000-42-1');
    expect(desc).not.toContain('Imported EPUB edition');
    expect(desc.split(/\s+/).length).toBeLessThanOrEqual(65);

    await page.goto(`/#/book/${books[0].id}`);
    await expect(
      page.getByText(/traditional shipwrights still bend seasoned oak ribs/i)
    ).toBeVisible();
  });

  test('PDF with selectable text skips title/copyright pages and extracts meaningful opening prose', async ({
    page,
  }) => {
    await page.goto('/');
    await clearAppStorage(page);
    await page.reload();

    const pdfBuffer = buildPdfBuffer({
      title: 'The Clockwork Estuary',
      author: 'Mara Sterling',
      pages: [
        [
          { text: 'The Clockwork Estuary', y: 660, fontSize: 20 },
          { text: 'By Mara Sterling', y: 620, fontSize: 13 },
          { text: 'Copyright © 2025 Peninsula House. All rights reserved.', y: 200, fontSize: 10 },
          { text: 'ISBN 978-1-4028-9462-6', y: 180, fontSize: 10 },
        ],
        [
          { text: 'The Clockwork Estuary', y: 760, fontSize: 9 },
          { text: 'Chapter 1', y: 700, fontSize: 16 },
          {
            text: 'Every autumn, migratory shorebirds gather along the brick locks of the northern',
            y: 665,
          },
          {
            text: 'canal before crossing the wider Atlantic bay. Naturalists spend dawn hours',
            y: 649,
          },
          {
            text: 'counting flocks and charting how tidal gates regulate coastal silt across marshes.',
            y: 633,
          },
          { text: '2', y: 20, fontSize: 9 },
        ],
      ],
    });

    await importSingleFile(page, {
      name: 'clockwork-estuary.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });

    const books = await readBooksFromIndexedDb(page);
    expect(books).toHaveLength(1);
    const desc = books[0].description;
    expect(desc).toContain('migratory shorebirds gather along the brick locks');
    expect(desc).not.toContain('Copyright');
    expect(desc).not.toContain('978-1-4028-9462-6');
    expect(desc).not.toContain('Imported PDF document');

    await page.goto('/#/');
    await expect(
      page.getByText(/migratory shorebirds gather along the brick locks/i)
    ).toBeVisible();

    await page.goto('/#/library');
    await page.getByRole('button', { name: 'List view' }).click();
    await expect(
      page.getByText(/migratory shorebirds gather along the brick locks/i)
    ).toBeVisible();
  });

  test('PDF with little or no extractable text leaves description empty without fake placeholders', async ({
    page,
  }) => {
    await page.goto('/');
    await clearAppStorage(page);
    await page.reload();

    const sparsePdf = buildPdfBuffer({
      title: 'Scanned Atlas Plates',
      pages: [
        [{ text: 'Page 1', y: 24, fontSize: 9 }],
        [],
      ],
    });

    await importSingleFile(page, {
      name: 'scanned-atlas-plates.pdf',
      mimeType: 'application/pdf',
      buffer: sparsePdf,
    });

    const books = await readBooksFromIndexedDb(page);
    expect(books).toHaveLength(1);
    expect(books[0].description).toBe('');

    await page.goto('/#/');
    await expect(page.getByText('Scanned Atlas Plates').first()).toBeVisible();
    await expect(page.getByText(/Imported PDF document/i)).toHaveCount(0);

    await page.goto(`/#/book/${books[0].id}`);
    await expect(page.getByRole('heading', { name: 'Scanned Atlas Plates' })).toBeVisible();
    await expect(page.getByText(/Imported PDF document/i)).toHaveCount(0);
  });

  test('pre-existing imported books retain their stored descriptions and metadata untouched', async ({
    page,
  }) => {
    await page.goto('/');
    await clearAppStorage(page);
    await page.reload();

    // First import a book normally so IndexedDB holds a genuine pre-existing BookRecord
    await importSingleFile(page, {
      name: 'legacy-field-notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(
        'Chapter 1\n\nOriginal plain text body preserved from an earlier import.\n',
        'utf8'
      ),
    });

    const initialBooks = await readBooksFromIndexedDb(page);
    expect(initialBooks).toHaveLength(1);
    const legacyId = initialBooks[0].id;

    const legacyDescription =
      'Pre-existing reader description preserved across future imports.';
    await page.evaluate(
      async ({ bookId, desc }) => {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.open('imthereader-library', 1);
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('books', 'readwrite');
            const store = tx.objectStore('books');
            const getReq = store.get(bookId);
            getReq.onsuccess = () => {
              const existing = getReq.result as IndexedBookRecord;
              store.put({
                ...existing,
                description: desc,
                progress: 25,
                status: 'currently_reading',
              });
            };
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          };
        });
      },
      { bookId: legacyId, desc: legacyDescription }
    );

    await page.reload();

    const newEpub = await buildEpubBuffer({
      id: 'urn:uuid:new-import',
      title: 'Fresh Observatory Volume',
      author: 'N. Observer',
      sections: [
        {
          id: 'ch1',
          href: 'ch1.xhtml',
          title: 'Introduction',
          bodyHtml:
            '<p>Astronomers built high-altitude domes along arid ridges to obtain steady night skies free from urban glare and coastal clouds. Their nightly glass plates recorded faint nebulae across both hemispheres.</p>',
        },
      ],
    });

    await importSingleFile(page, {
      name: 'fresh-observatory.epub',
      mimeType: 'application/epub+zip',
      buffer: newEpub,
    });

    const books = await readBooksFromIndexedDb(page);
    const legacy = books.find((b) => b.id === legacyId);
    const fresh = books.find((b) => b.title === 'Fresh Observatory Volume');

    expect(legacy).toBeDefined();
    expect(legacy?.description).toBe(legacyDescription);
    expect(legacy?.progress).toBe(25);
    expect(fresh?.description).toContain('high-altitude domes along arid ridges');

    await page.goto(`/#/book/${legacyId}`);
    await expect(page.getByText(legacyDescription)).toBeVisible();
  });
});
