import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { parseTxtBook, searchTxtChapters } from '../txtParser';
import { generateEditorialCoverSvg } from '../coverArt';
import { detectFormat } from '../formats';
import {
  READING_THEMES,
  READING_THEME_ORDER,
  getNavPulseColors,
} from '../../themes/readingThemes';
import { buildRouteHash, parseHash } from '../../context/RouterContext';
import {
  DUPLICATE_BOOKMARK_MESSAGE,
  areSameCanonicalPositions,
  isDuplicateBookmark,
} from '../bookmarks';
import type { AppSettings, BookRecord, Bookmark, Highlight, ReadingSession } from '../../types';
import { formatBytes, formatDurationMinutes } from '../../utils/format';
import {
  computeSha256Hex,
  isValidSha256Hex,
  sha256FallbackHex,
} from '../fingerprint';
import {
  BACKUP_APP_ID,
  BACKUP_TYPE,
  BACKUP_VERSION,
  analyzeBackupRestore,
  buildBackupPayload,
  hydrateRestoredHighlights,
  mergePersonalNotesNonDestructively,
  parseAndValidateBackup,
} from '../backup';
import { DEFAULT_APP_SETTINGS } from '../../storage/preferences';
import {
  buildConciseDescription,
  cleanDescriptionText,
  reconstructPdfPageParagraphs,
  splitIntoSentences,
} from '../description';
import {
  computePdfProgressPercentage,
  computeTxtProgressPercentage,
  partitionParagraphHighlights,
} from '../progress';
import {
  applyBookProgressUpdate,
  applyReadingSessionIncrement,
  createVisibleReadingStopwatch,
  enqueueSerialized,
} from '../stateHelpers';
import {
  areReaderPropsEqual,
  createSwipeTracker,
} from '../../utils/readerGestures';

describe('TXT Parser & Search', () => {
  it('detects chapters and splits paragraphs cleanly', () => {
    const sample = `# A Quiet Essay\n\nChapter 1: Morning\n\nFirst paragraph on morning light.\n\nSecond paragraph on steady focus.\n\nChapter 2: Evening\n\nClosing notes on calm reading.`;
    const parsed = parseTxtBook(sample, 'Fallback');
    expect(parsed.title).toBe('A Quiet Essay');
    expect(parsed.chapters).toHaveLength(2);
    expect(parsed.chapters[0].title).toBe('Chapter 1: Morning');
    expect(parsed.chapters[0].paragraphs).toHaveLength(2);
    expect(parsed.chapters[1].title).toBe('Chapter 2: Evening');
    expect(parsed.totalWords).toBeGreaterThan(10);
  });

  it('finds case-insensitive matches across chapters', () => {
    const parsed = parseTxtBook(
      `Chapter 1: Start\n\nWarm paper eases eye strain.\n\nChapter 2: Next\n\nWarm candlelight on paper.`,
      'Test'
    );
    const matches = searchTxtChapters(parsed.chapters, 'warm');
    expect(matches).toHaveLength(2);
    expect(matches[0].chapterIndex).toBe(0);
    expect(matches[1].chapterIndex).toBe(1);
  });
});

describe('Local EPUB Container Packing', () => {
  it('stores and reads mimetype and OPF container inside a ZIP-based EPUB', async () => {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file(
      'META-INF/container.xml',
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      'OEBPS/content.opf',
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Personal Edition</dc:title></metadata></package>`
    );
    const buffer = await zip.generateAsync({ type: 'arraybuffer' });
    const loaded = await JSZip.loadAsync(buffer);
    const mimetype = await loaded.file('mimetype')?.async('string');
    const opf = await loaded.file('OEBPS/content.opf')?.async('string');

    expect(mimetype).toBe('application/epub+zip');
    expect(opf).toContain('Personal Edition');
  });
});

describe('Cover Art & Format Validation', () => {
  it('escapes XML special characters in generated SVG covers', () => {
    const svg = generateEditorialCoverSvg({
      title: 'Sense & Sensibility <Vol. 1>',
      author: 'Jane "Austen"',
    });
    expect(svg).toContain('&amp;');
    expect(svg).toContain('&lt;Vol. 1&gt;');
    expect(svg).not.toContain('<Vol. 1>');
  });

  it('detects supported formats and rejects unsupported extensions', () => {
    expect(detectFormat('novel.EPUB')).toBe('epub');
    expect(detectFormat('paper.pdf')).toBe('pdf');
    expect(detectFormat('notes.txt')).toBe('txt');
    expect(detectFormat('archive.zip')).toBeNull();
    expect(detectFormat('book.mobi')).toBeNull();
  });
});

describe('Reading Themes Completeness', () => {
  it('defines all six reading themes with complete palettes and highlight swatches', () => {
    expect(READING_THEME_ORDER).toEqual([
      'paper',
      'sepia',
      'classic_light',
      'dark',
      'midnight',
      'sage',
    ]);

    for (const id of READING_THEME_ORDER) {
      const theme = READING_THEMES[id];
      expect(theme.background).toBeTruthy();
      expect(theme.primaryText).toBeTruthy();
      expect(theme.secondaryText).toBeTruthy();
      expect(theme.selectionBg).toBeTruthy();
      expect(theme.linkColor).toBeTruthy();
      expect(theme.toolbarBg).toBeTruthy();
      expect(theme.borderColor).toBeTruthy();
      expect(Object.keys(theme.highlightColors)).toEqual([
        'amber',
        'terracotta',
        'sage',
        'periwinkle',
        'rose',
      ]);
    }
  });
});

describe('Routing & Formatting Utilities', () => {
  it('builds deep-link reader URLs for highlights and pages', () => {
    const url = buildRouteHash({
      name: 'reader',
      bookId: 'book-123',
      jump: {
        chapter: 2,
        offset: 480,
        highlightId: 'hl-9',
      },
    });
    expect(url).toBe('#/read/book-123?chapter=2&offset=480&hl=hl-9');
  });

  it('falls back safely to home when legacy #/discover route is visited', () => {
    expect(parseHash('#/discover')).toEqual({ name: 'home' });
    expect(parseHash('#/discover?category=Fiction')).toEqual({ name: 'home' });
    expect(parseHash('#/book/book-1')).toEqual({ name: 'book', bookId: 'book-1' });
  });

  it('formats durations and file sizes cleanly', () => {
    expect(formatDurationMinutes(30)).toBe('< 1m');
    expect(formatDurationMinutes(900)).toBe('15m');
    expect(formatDurationMinutes(5400)).toBe('1h 30m');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
  });

  it('round-trips extended bookmark jump query parameters', () => {
    const hash = buildRouteHash({
      name: 'reader',
      bookId: 'book-txt',
      jump: {
        chapter: 1,
        offset: 640,
        paragraph: 4,
        ratio: 0.42,
        bookmarkId: 'bm-7',
      },
    });
    expect(parseHash(hash)).toEqual({
      name: 'reader',
      bookId: 'book-txt',
      jump: {
        cfi: undefined,
        page: undefined,
        chapter: 1,
        offset: 640,
        paragraph: 4,
        ratio: 0.42,
        highlightId: undefined,
        bookmarkId: 'bm-7',
      },
    });
  });
});

describe('Bookmark Canonical Deduplication & Pulse Theme Colors', () => {
  const makeBookmark = (
    id: string,
    bookId: string,
    location: Bookmark['location']
  ): Bookmark => ({
    id,
    bookId,
    title: `Title ${id}`,
    location,
    createdAt: Number(id.replace(/\D/g, '') || 1000),
  });

  it('detects duplicate EPUB bookmarks by canonical CFI regardless of label/percentage', () => {
    const existing = [
      makeBookmark('bm-1', 'epub-1', {
        percentage: 24,
        cfi: 'epubcfi(/6/4!/4/2/10/1:0)',
        label: 'Chapter I',
      }),
    ];
    expect(
      isDuplicateBookmark(
        existing,
        {
          bookId: 'epub-1',
          location: {
            percentage: 25,
            cfi: ' epubcfi(/6/4!/4/2/10/1:0) ',
            label: 'Different Label',
          },
        },
        'epub'
      )
    ).toBe(true);

    expect(
      isDuplicateBookmark(
        existing,
        {
          bookId: 'epub-1',
          location: {
            percentage: 25,
            cfi: 'epubcfi(/6/4!/4/2/12/1:0)',
            label: 'Chapter I',
          },
        },
        'epub'
      )
    ).toBe(false);
    expect(DUPLICATE_BOOKMARK_MESSAGE).toBe(
      "You've already bookmarked this reading position."
    );
  });

  it('detects duplicate PDF bookmarks by page and optional scrollRatio', () => {
    const existing = [
      makeBookmark('bm-1', 'pdf-1', {
        percentage: 33,
        page: 4,
        totalPages: 12,
        label: 'Page 4 of 12',
      }),
    ];
    expect(
      isDuplicateBookmark(
        existing,
        {
          bookId: 'pdf-1',
          location: { percentage: 33, page: 4, totalPages: 12 },
        },
        'pdf'
      )
    ).toBe(true);
    expect(
      isDuplicateBookmark(
        existing,
        {
          bookId: 'pdf-1',
          location: { percentage: 42, page: 5, totalPages: 12 },
        },
        'pdf'
      )
    ).toBe(false);
    expect(
      areSameCanonicalPositions(
        { percentage: 20, page: 2, scrollRatio: 0.45 },
        { percentage: 20, page: 2, scrollRatio: 0.452 },
        'pdf'
      )
    ).toBe(true);
    expect(
      areSameCanonicalPositions(
        { percentage: 20, page: 2, scrollRatio: 0.45 },
        { percentage: 20, page: 2, scrollRatio: 0.72 },
        'pdf'
      )
    ).toBe(false);
  });

  it('detects duplicate TXT bookmarks by chapterIndex + charOffset even if page number reflows', () => {
    const existing = [
      makeBookmark('bm-1', 'txt-1', {
        percentage: 40,
        chapterIndex: 1,
        paragraphIndex: 3,
        charOffset: 512,
        page: 2,
      }),
    ];
    expect(
      isDuplicateBookmark(
        existing,
        {
          bookId: 'txt-1',
          location: {
            percentage: 48,
            chapterIndex: 1,
            paragraphIndex: 3,
            charOffset: 512,
            page: 5,
          },
        },
        'txt'
      )
    ).toBe(true);
    expect(
      isDuplicateBookmark(
        existing,
        {
          bookId: 'txt-1',
          location: {
            percentage: 48,
            chapterIndex: 1,
            paragraphIndex: 4,
            charOffset: 680,
            page: 2,
          },
        },
        'txt'
      )
    ).toBe(false);
  });

  it('computes valid rgba pulse colors for all six reading themes', () => {
    for (const id of READING_THEME_ORDER) {
      const pulse = getNavPulseColors(READING_THEMES[id]);
      expect(pulse.bg).toMatch(/^rgba\(\d+, \d+, \d+, 0\.\d+\)$/);
      expect(pulse.ring).toMatch(/^rgba\(\d+, \d+, \d+, 0\.\d+\)$/);
    }
  });
});

describe('Content Fingerprint & Metadata Backup/Restore', () => {
  it('computes identical SHA-256 hex via Web Crypto and fallback implementation', async () => {
    const encoder = new TextEncoder();
    const shortBytes = encoder.encode('abc');
    const longBytes = encoder.encode(
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'.repeat(3)
    );

    const expectedShort =
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

    expect(sha256FallbackHex(shortBytes)).toBe(expectedShort);
    expect(await computeSha256Hex(shortBytes)).toBe(expectedShort);
    expect(await computeSha256Hex(longBytes)).toBe(sha256FallbackHex(longBytes));
    expect(isValidSha256Hex(expectedShort)).toBe(true);
    expect(isValidSha256Hex('not-a-hash')).toBe(false);
  });

  it('builds a metadata-only backup without ebook binaries, covers, caches, or highlight quotes', async () => {
    const sampleTxt =
      'Chapter 1: Morning\n\nGolden light settles onto the desk.\n\nSecond paragraph of quiet study.';
    const rawBuffer = new TextEncoder().encode(sampleTxt).buffer;
    const book: BookRecord = {
      id: 'txt-local-1',
      title: 'Morning Notes',
      author: 'Sample Author',
      description: 'Test description',
      categories: ['Essays'],
      format: 'txt',
      fileSize: rawBuffer.byteLength,
      chapterCount: 1,
      coverDataUrl: 'data:image/png;base64,FAKE_COVER_DATA',
      addedAt: 1_700_000_000_000,
      lastOpenedAt: 1_700_001_000_000,
      status: 'currently_reading',
      progress: {
        percentage: 52,
        chapterIndex: 0,
        paragraphIndex: 1,
        charOffset: 38,
      },
      epubLocationsCache: '{"cached":"locations"}',
      readingSeconds: 240,
      isFavorite: true,
      personalNotes: 'Private personal thought.',
    };
    const bookmarks: Bookmark[] = [
      {
        id: 'bm-1',
        bookId: 'txt-local-1',
        title: 'Desk passage',
        location: { percentage: 52, chapterIndex: 0, charOffset: 38 },
        createdAt: 1_700_000_500_000,
      },
    ];
    const highlights: Highlight[] = [
      {
        id: 'hl-1',
        bookId: 'txt-local-1',
        quote: 'Golden light settles onto the desk.',
        note: 'Key line',
        color: 'terracotta',
        createdAt: 1_700_000_600_000,
        updatedAt: 1_700_000_600_000,
        chapterIndex: 0,
        startOffset: 0,
        endOffset: 35,
        locationLabel: 'Ch. 1 · Morning',
        percentage: 30,
      },
    ];
    const sessions: ReadingSession[] = [
      {
        id: 'ses-txt-local-1-2026-12-16',
        bookId: 'txt-local-1',
        dateKey: '2026-12-16',
        seconds: 240,
        startedAt: 1_700_000_900_000,
        endedAt: 1_700_001_140_000,
      },
    ];

    const customSettings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      websiteAppearance: 'dark',
      reader: {
        ...DEFAULT_APP_SETTINGS.reader,
        readingTheme: 'sepia',
        fontFamily: 'literata',
        fontSize: 22,
      },
    };

    const { payload, backfilledChecksums } = await buildBackupPayload({
      books: [book],
      bookmarks,
      highlights,
      sessions,
      settings: customSettings,
      getFileBuffer: async (id) =>
        id === book.id ? rawBuffer.slice(0) : undefined,
    });

    expect(payload.app).toBe(BACKUP_APP_ID);
    expect(payload.backupVersion).toBe(BACKUP_VERSION);
    expect(payload.backupType).toBe(BACKUP_TYPE);
    expect(backfilledChecksums).toHaveLength(1);
    expect(isValidSha256Hex(payload.books[0].identity.sha256)).toBe(true);

    const json = JSON.stringify(payload);
    expect(json).not.toContain('FAKE_COVER_DATA');
    expect(json).not.toContain('epubLocationsCache');
    expect(json).not.toContain('Golden light settles onto the desk.');
    expect(json).not.toContain('Second paragraph of quiet study.');
    expect(json).toContain('Private personal thought.');
    expect(payload.preferences.websiteAppearance).toBe('dark');
    expect(payload.preferences.reader.fontSize).toBe(22);

    const reparsed = parseAndValidateBackup(json);
    expect(reparsed.books).toHaveLength(1);
    expect(reparsed.books[0].highlights[0].anchor).toEqual({
      chapterIndex: 0,
      startOffset: 0,
      endOffset: 35,
    });
  });

  it('rejects invalid JSON, unsupported versions, and backups with embedded binaries', () => {
    expect(() => parseAndValidateBackup('{not-json')).toThrow();
    expect(() =>
      parseAndValidateBackup(
        JSON.stringify({
          app: BACKUP_APP_ID,
          backupVersion: 99,
          backupType: BACKUP_TYPE,
          createdAt: new Date().toISOString(),
          preferences: DEFAULT_APP_SETTINGS,
          books: [],
        })
      )
    ).toThrow(/Unsupported backup version/i);
    expect(() =>
      parseAndValidateBackup(
        JSON.stringify({
          app: BACKUP_APP_ID,
          backupVersion: BACKUP_VERSION,
          backupType: BACKUP_TYPE,
          createdAt: new Date().toISOString(),
          preferences: DEFAULT_APP_SETTINGS,
          fileData: 'binary',
          books: [],
        })
      )
    ).toThrow(/binary/i);
  });

  it('matches books strictly by SHA-256, flags same-title mismatches and newer local progress, and hydrates TXT quotes locally', async () => {
    const origBytes = new TextEncoder().encode(
      'Chapter 1: Morning\n\nExact sentence for highlight reconstruction.\n\nMore prose.'
    );
    const modifiedBytes = new TextEncoder().encode(
      'Chapter 1: Morning\n\nDifferent edition text with same book title.'
    );
    const origSha = await computeSha256Hex(origBytes);
    const modSha = await computeSha256Hex(modifiedBytes);

    const backup = parseAndValidateBackup(
      JSON.stringify({
        app: BACKUP_APP_ID,
        backupVersion: BACKUP_VERSION,
        backupType: BACKUP_TYPE,
        createdAt: new Date().toISOString(),
        preferences: DEFAULT_APP_SETTINGS,
        books: [
          {
            identity: {
              bookId: 'old-device-1',
              title: 'Morning Essay',
              author: 'A. Writer',
              format: 'txt',
              fileSize: origBytes.byteLength,
              addedAt: new Date(1_700_000_000_000).toISOString(),
              sha256: origSha,
            },
            progress: {
              status: 'currently_reading',
              isFavorite: false,
              personalNotes: 'Backup note',
              readingSeconds: 180,
              percentage: 25,
              location: { percentage: 25, chapterIndex: 0, charOffset: 10 },
              lastOpenedAt: new Date(1_700_000_500_000).toISOString(),
            },
            bookmarks: [
              {
                id: 'bm-orig',
                title: 'Opening',
                location: { percentage: 25, chapterIndex: 0, charOffset: 10 },
                createdAt: new Date(1_700_000_400_000).toISOString(),
              },
            ],
            highlights: [
              {
                id: 'hl-orig',
                color: 'sage',
                note: 'Remember',
                createdAt: new Date(1_700_000_450_000).toISOString(),
                updatedAt: new Date(1_700_000_450_000).toISOString(),
                locationLabel: 'Ch. 1 · Morning',
                percentage: 40,
                anchor: {
                  chapterIndex: 0,
                  startOffset: 0,
                  endOffset: 44,
                },
              },
            ],
          },
          {
            identity: {
              bookId: 'old-device-2',
              title: 'Modified Title Edition',
              author: 'B. Writer',
              format: 'txt',
              fileSize: 999,
              addedAt: new Date(1_700_000_000_000).toISOString(),
              sha256: origSha.replace(/^./, origSha[0] === 'a' ? 'b' : 'a'),
            },
            progress: {
              status: 'want_to_read',
              isFavorite: false,
              personalNotes: '',
              readingSeconds: 0,
              percentage: 0,
              location: { percentage: 0 },
            },
            bookmarks: [],
            highlights: [],
          },
        ],
      })
    );

    const localMatchedBook: BookRecord = {
      id: 'new-device-book-1',
      title: 'Morning Essay',
      author: 'A. Writer',
      description: 'Essay description',
      categories: [],
      format: 'txt',
      fileSize: origBytes.byteLength,
      chapterCount: 1,
      addedAt: 1_700_001_000_000,
      lastOpenedAt: 1_700_002_000_000, // newer than backup!
      status: 'currently_reading',
      progress: { percentage: 80, chapterIndex: 0, charOffset: 60 },
      readingSeconds: 400,
      isFavorite: false,
      personalNotes: 'Local note',
    };

    const localDifferentEdition: BookRecord = {
      id: 'new-device-book-2',
      title: 'Modified Title Edition',
      author: 'B. Writer',
      description: 'Modified edition',
      categories: [],
      format: 'txt',
      fileSize: modifiedBytes.byteLength,
      chapterCount: 1,
      addedAt: 1_700_001_000_000,
      status: 'want_to_read',
      progress: { percentage: 0 },
      readingSeconds: 0,
      isFavorite: false,
      personalNotes: '',
      contentSha256: modSha,
    };

    const analysis = await analyzeBackupRestore({
      backup,
      books: [localMatchedBook, localDifferentEdition],
      bookmarks: [],
      highlights: [],
      sessions: [],
      currentSettings: DEFAULT_APP_SETTINGS,
      getFileBuffer: async (id) => {
        if (id === localMatchedBook.id) return origBytes.buffer.slice(0);
        if (id === localDifferentEdition.id)
          return modifiedBytes.buffer.slice(0);
        return undefined;
      },
    });

    expect(analysis.matched).toHaveLength(1);
    expect(analysis.matched[0].localBook.id).toBe(localMatchedBook.id);
    expect(analysis.matched[0].hasProgressConflict).toBe(true);
    expect(analysis.unavailable).toHaveLength(1);
    expect(analysis.unavailable[0].sameTitleMismatch).toBe(true);

    const hydrated = await hydrateRestoredHighlights({
      book: localMatchedBook,
      highlights: analysis.matched[0].newHighlights,
      buffer: origBytes.buffer.slice(0),
    });
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0].quote).toBe(
      'Exact sentence for highlight reconstruction.'
    );
    expect(
      mergePersonalNotesNonDestructively('Local note', 'Backup note')
    ).toContain('Local note');
    expect(
      mergePersonalNotesNonDestructively('Local note', 'Backup note')
    ).toContain('Backup note');
  });
});

describe('Automatic Book Description Extraction', () => {
  it('cleans HTML entities and tags without leaking markup or control noise', () => {
    const cleaned = cleanDescriptionText(
      '<p>An exploration of <em>quiet</em> craft &mdash; why patient work endures&#x2026;</p><nav>Chapter 1</nav>'
    );
    expect(cleaned).toBe('An exploration of quiet craft — why patient work endures…');
    expect(cleaned).not.toContain('Chapter 1');
    expect(cleaned).not.toContain('<p>');
  });

  it('condenses verbose metadata into 2 to 3 concise sentences within ~30 to 60 words', () => {
    const meta = `<p>Set along a windswept northern coast in the late nineteenth century, this novel follows a cartographer and his estranged sister as they reconstruct an unmapped archipelago from surviving logs and oral histories. Their search exposes forgotten treaties that still govern every harbor along the peninsula. Over four seasons of careful fieldwork, old rivalries give way to an unexpected reckoning with memory and family obligation. A fifth sentence adds further detail that should remain trimmed from the compact library blurb.</p>`;

    const summary = buildConciseDescription([meta], {
      title: 'Northern Logs',
      isMetadata: true,
    });

    const words = summary.split(/\s+/).length;
    const sentences = splitIntoSentences(summary);
    expect(sentences.length).toBeGreaterThanOrEqual(2);
    expect(sentences.length).toBeLessThanOrEqual(3);
    expect(words).toBeGreaterThanOrEqual(30);
    expect(words).toBeLessThanOrEqual(65);
    expect(summary).toContain('windswept northern coast');
    expect(summary).not.toContain('fifth sentence');
  });

  it('skips copyright, ISBN, publisher lines, ToC dot leaders, and short titles before extracting prose', () => {
    const blocks = [
      'THE ART OF FIELD NOTES',
      'By Clara Vance',
      'Copyright © 2024 Clara Vance. All rights reserved.',
      'ISBN 978-0-123456-78-9',
      'Published in 2024 by Harbor Press',
      'Chapter 1: Foundations .......... 1',
      'Introduction',
      'Field notebooks have shaped scientific discovery for centuries by turning fleeting observations into durable evidence. Across botany, geology, and astronomy, careful sketching taught observers to notice structural relationships that hasty summaries often miss. Today those same disciplined habits help modern readers think clearly on paper.',
    ];

    const desc = buildConciseDescription(blocks, {
      title: 'The Art of Field Notes',
      author: 'Clara Vance',
    });

    expect(desc).toContain('Field notebooks have shaped scientific discovery');
    expect(desc).not.toContain('Copyright');
    expect(desc).not.toContain('978-0-123456-78-9');
    expect(desc).not.toContain('Harbor Press');
    expect(desc).not.toContain('Foundations');
    expect(splitIntoSentences(desc).length).toBeGreaterThanOrEqual(2);
  });

  it('reconstructs PDF paragraphs from Y-positioned text items while dropping margin headers and joining hyphenation', () => {
    const items = [
      // Running top header near y=760 on 792pt page -> should be dropped
      { str: 'Chapter 1', transform: [1, 0, 0, 10, 72, 765], height: 10, hasEOL: true },
      // Body paragraph 1 (wrapped with hyphenation)
      { str: 'Coastal cities have always negoti-', transform: [1, 0, 0, 12, 72, 680], height: 12, hasEOL: true },
      { str: 'ated a delicate boundary with', transform: [1, 0, 0, 12, 72, 666], height: 12, hasEOL: true },
      { str: 'rising tides and seasonal storms.', transform: [1, 0, 0, 12, 72, 652], height: 12, hasEOL: true },
      // Large vertical gap -> paragraph 2
      { str: 'Engineers and historians trace how', transform: [1, 0, 0, 12, 72, 616], height: 12, hasEOL: true },
      { str: 'stone seawalls reshaped civic life.', transform: [1, 0, 0, 12, 72, 602], height: 12, hasEOL: true },
      // Running bottom page number near y=20 on 792pt page -> dropped
      { str: '12', transform: [1, 0, 0, 10, 290, 20], height: 10, hasEOL: true },
    ];

    const paragraphs = reconstructPdfPageParagraphs(items, 792);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toBe(
      'Coastal cities have always negotiated a delicate boundary with rising tides and seasonal storms.'
    );
    expect(paragraphs[1]).toBe(
      'Engineers and historians trace how stone seawalls reshaped civic life.'
    );

    const desc = buildConciseDescription(paragraphs);
    expect(desc).toBe(
      'Coastal cities have always negotiated a delicate boundary with rising tides and seasonal storms. Engineers and historians trace how stone seawalls reshaped civic life.'
    );
  });

  it('returns empty string when input contains only sparse tokens or unparseable boilerplate', () => {
    expect(
      buildConciseDescription(['Page 1', 'Copyright © 2025. All rights reserved.', '12', 'Index'])
    ).toBe('');
    expect(buildConciseDescription(['   ', '### /// @@@'])).toBe('');
  });
});

describe('HTML Entity Decoding in Descriptions', () => {
  it('decodes named, numeric, and double-escaped entities into clean plain text', () => {
    const raw =
      '&lt;p&gt;Caf&eacute; chronologies &amp;amp; tidal atlases &mdash; &copy; 1924&#39;s archivist&#x2026;&lt;/p&gt;';
    expect(cleanDescriptionText(raw)).toBe(
      'Café chronologies & tidal atlases — © 1924\'s archivist…'
    );
  });
});

describe('Data Integrity & State Helpers', () => {
  it('serializes concurrent async IndexedDB write tasks strictly in call order', async () => {
    const queueRef = { current: Promise.resolve() as Promise<unknown> };
    const writtenOrder: number[] = [];

    // First write intentionally delays longer than second write; queue must still enforce FIFO
    const p1 = enqueueSerialized(queueRef, async () => {
      await new Promise((r) => setTimeout(r, 30));
      writtenOrder.push(1);
    });
    const p2 = enqueueSerialized(queueRef, async () => {
      writtenOrder.push(2);
    });

    await Promise.all([p1, p2]);
    expect(writtenOrder).toEqual([1, 2]);
  });

  it('computes atomic book progress & reading session accumulation cleanly', () => {
    const initialBook: BookRecord = {
      id: 'book-atomic-1',
      title: 'Atomic Progress',
      author: 'Author',
      description: '',
      categories: ['Imported', 'TXT'],
      format: 'txt',
      fileSize: 100,
      status: 'want_to_read',
      isFavorite: false,
      personalNotes: '',
      addedAt: 1000,
      progress: { percentage: 0, label: 'Not started' },
      readingSeconds: 0,
    };

    const progressed = applyBookProgressUpdate(
      initialBook,
      { percentage: 42, chapterIndex: 1, page: 3, totalPages: 6 },
      2000
    );
    expect(progressed.status).toBe('currently_reading');
    expect(progressed.progress.percentage).toBe(42);
    expect(progressed.lastOpenedAt).toBe(2000);

    const completed = applyBookProgressUpdate(
      progressed,
      { percentage: 99, chapterIndex: 5, page: 6, totalPages: 6 },
      3000
    );
    expect(completed.status).toBe('completed');
    expect(completed.completedAt).toBe(3000);

    const ses1 = applyReadingSessionIncrement({
      sessions: [],
      bookId: 'book-atomic-1',
      deltaSeconds: 15,
      dateKey: '2026-12-17',
      now: 15_000,
    });
    expect(ses1.targetSession.seconds).toBe(15);

    const ses2 = applyReadingSessionIncrement({
      sessions: ses1.nextSessions,
      bookId: 'book-atomic-1',
      deltaSeconds: 12,
      dateKey: '2026-12-17',
      now: 30_000,
    });
    expect(ses2.targetSession.seconds).toBe(27);
    expect(ses2.nextSessions).toHaveLength(1);
  });

  it('excludes hidden-tab intervals from visible active reading time', () => {
    const sw = createVisibleReadingStopwatch(true, 0);
    // Visible for 10s
    sw.setVisible(false, 10_000);
    // Hidden for 60s (must be completely excluded)
    sw.setVisible(true, 70_000);
    // Visible for another 8s -> total visible = 18s
    expect(sw.consumeChunkSeconds(15, 78_000)).toBe(18);
    expect(sw.consumeChunkSeconds(15, 79_000)).toBe(0);
    // Visible 4s more -> remainder >= 3s flushes 5s (4s + 1s carryover)
    expect(sw.consumeRemainingSeconds(3, 83_000)).toBe(5);
  });
});

describe('Format Progress & Overlapping Highlights', () => {
  it('never marks a 1-page PDF completed immediately on open while tracking zoom scroll', () => {
    // Unscrollable 1-page PDF opens at 50%, not 100%
    expect(
      computePdfProgressPercentage({ page: 1, numPages: 1, maxScroll: 0, scrollRatio: 0 })
    ).toBe(50);

    // Zoomed scrollable 1-page PDF progresses along vertical scroll and completes near bottom
    expect(
      computePdfProgressPercentage({ page: 1, numPages: 1, maxScroll: 400, scrollRatio: 0 })
    ).toBe(10);
    expect(
      computePdfProgressPercentage({ page: 1, numPages: 1, maxScroll: 400, scrollRatio: 0.5 })
    ).toBe(53);
    expect(
      computePdfProgressPercentage({ page: 1, numPages: 1, maxScroll: 400, scrollRatio: 0.92 })
    ).toBe(100);

    // Multi-page PDF scales across total pages
    expect(computePdfProgressPercentage({ page: 1, numPages: 4 })).toBe(25);
    expect(computePdfProgressPercentage({ page: 4, numPages: 4 })).toBe(100);
  });

  it('computes TXT progress cleanly for single-chapter and scrolled modes', () => {
    expect(
      computeTxtProgressPercentage({
        chapterIndex: 0,
        totalChapters: 1,
        pageIndex: 0,
        totalPagesInChapter: 1,
        flow: 'scrolled',
        scrollRatio: 0,
      })
    ).toBe(1);

    expect(
      computeTxtProgressPercentage({
        chapterIndex: 0,
        totalChapters: 1,
        pageIndex: 0,
        totalPagesInChapter: 1,
        flow: 'scrolled',
        scrollRatio: 0.54,
      })
    ).toBe(54);

    expect(
      computeTxtProgressPercentage({
        chapterIndex: 0,
        totalChapters: 1,
        pageIndex: 0,
        totalPagesInChapter: 1,
        flow: 'scrolled',
        scrollRatio: 1,
      })
    ).toBe(100);
  });

  it('partitions overlapping and nested TXT highlights cleanly without losing either highlight', () => {
    const segs = partitionParagraphHighlights(
      [
        { id: 'outer', startOffset: 10, endOffset: 40, createdAt: 100 },
        { id: 'inner', startOffset: 18, endOffset: 28, createdAt: 200 },
      ],
      10,
      0,
      30
    );

    expect(segs).toEqual([
      {
        start: 0,
        end: 8,
        covering: [expect.objectContaining({ id: 'outer' })],
      },
      {
        start: 8,
        end: 18,
        covering: [
          expect.objectContaining({ id: 'outer' }),
          expect.objectContaining({ id: 'inner' }),
        ],
      },
      {
        start: 18,
        end: 30,
        covering: [expect.objectContaining({ id: 'outer' })],
      },
    ]);
  });
});

describe('Swipe Navigation & Reader Memoization Helpers', () => {
  it('detects horizontal touch swipes cleanly and ignores vertical scrolls or active text selections', () => {
    const tracker = createSwipeTracker();

    // Left swipe -> next page
    tracker.recordStart(280, 300, 'touch', null, null, 1000);
    expect(tracker.consumeSwipe(180, 308, null, true, 1220)).toBe('next');

    // Right swipe -> prev page
    tracker.recordStart(120, 300, 'touch', null, null, 2000);
    expect(tracker.consumeSwipe(220, 295, null, true, 2240)).toBe('prev');

    // Mouse drag is NOT treated as touch swipe
    tracker.recordStart(280, 300, 'mouse', null, null, 3000);
    expect(tracker.consumeSwipe(160, 300, null, true, 3200)).toBeNull();

    // Vertical scroll gesture is ignored
    tracker.recordStart(200, 400, 'touch', null, null, 4000);
    expect(tracker.consumeSwipe(160, 260, null, true, 4200)).toBeNull();

    // Active non-collapsed text selection cancels swipe
    const activeSelection = {
      isCollapsed: false,
      toString: () => 'Selected phrase',
    } as unknown as Selection;
    tracker.recordStart(260, 300, 'touch', null, activeSelection, 5000);
    expect(
      tracker.consumeSwipe(140, 300, activeSelection, true, 5200)
    ).toBeNull();

    // Disabled (e.g. scrolled mode) ignores horizontal swipe
    tracker.recordStart(260, 300, 'touch', null, null, 6000);
    expect(tracker.consumeSwipe(140, 300, null, false, 6200)).toBeNull();
  });

  it('skips reader re-renders when only volatile BookRecord progress/time metadata changes', () => {
    const baseBook: BookRecord = {
      id: 'book-memo-1',
      title: 'Memoized Monograph',
      author: 'Author',
      description: '',
      categories: ['Imported', 'TXT'],
      format: 'txt',
      fileSize: 512,
      status: 'currently_reading',
      isFavorite: false,
      personalNotes: '',
      addedAt: 1000,
      progress: { percentage: 10 },
      readingSeconds: 15,
    };
    const sameRefSettings = DEFAULT_APP_SETTINGS.reader;
    const sameRefTokens = READING_THEMES.paper;
    const sameHighlights: Highlight[] = [];

    const prevProps = {
      bookRecord: baseBook,
      readerSettings: sameRefSettings,
      tokens: sameRefTokens,
      highlights: sameHighlights,
    };
    const nextWithUpdatedTime = {
      ...prevProps,
      bookRecord: {
        ...baseBook,
        readingSeconds: 30,
        progress: { percentage: 45 },
      },
    };
    expect(areReaderPropsEqual(prevProps, nextWithUpdatedTime)).toBe(true);

    const nextWithThemeChange = {
      ...prevProps,
      tokens: READING_THEMES.sepia,
    };
    expect(areReaderPropsEqual(prevProps, nextWithThemeChange)).toBe(false);
  });
});
