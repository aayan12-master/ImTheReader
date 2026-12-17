import type { Book as EpubBook } from 'epubjs';
import type { PDFDocumentProxy } from 'pdfjs-dist';

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  sect: '§',
  para: '¶',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  lsaquo: '‹',
  rsaquo: '›',
  sbquo: '‚',
  bdquo: '„',
  prime: '′',
  Prime: '″',
  times: '×',
  divide: '÷',
  plusmn: '±',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  auml: 'ä',
  aring: 'å',
  aelig: 'æ',
  ccedil: 'ç',
  iacute: 'í',
  igrave: 'ì',
  icirc: 'î',
  iuml: 'ï',
  ntilde: 'ñ',
  oacute: 'ó',
  ograve: 'ò',
  ocirc: 'ô',
  ouml: 'ö',
  oslash: 'ø',
  uacute: 'ú',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  shy: '',
};

let entityTextarea: HTMLTextAreaElement | null = null;

function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes('&')) return input;

  let out = input.replace(/&#(x?[0-9a-f]+);/gi, (full, code: string) => {
    const val = code.toLowerCase().startsWith('x')
      ? parseInt(code.slice(1), 16)
      : parseInt(code, 10);
    if (!Number.isFinite(val) || val < 32 || val > 0x10ffff) return ' ';
    try {
      return String.fromCodePoint(val);
    } catch {
      return full;
    }
  });

  out = out.replace(/&([a-z][a-z0-9]{1,31});/gi, (full, name: string) => {
    const key = name.toLowerCase();
    if (key in NAMED_ENTITIES) return NAMED_ENTITIES[key];
    if (typeof document !== 'undefined') {
      try {
        entityTextarea = entityTextarea ?? document.createElement('textarea');
        entityTextarea.innerHTML = full;
        const decoded = entityTextarea.value;
        if (decoded && decoded !== full) return decoded;
      } catch {
        // Fallback to raw entity token if DOM decoding fails
      }
    }
    return full;
  });

  return out;
}

const BOILERPLATE_PATTERN =
  /\b(?:copyright\s*©?|all rights reserved|isbn[\s:-]*[\d-x]{9,}|issn[\s:-]*[\d-x]{7,}|doi:\s*\S+|library of congress|cataloging-in-publication|printed in (?:the )?(?:united states|u\.s\.a\.|u\.k\.|united kingdom|china|india|canada)|first (?:american |british )?(?:edition|published|printing)|reproduced,? stored in a retrieval|no part of this (?:book|publication)|creative commons|permission of the publisher|cover (?:design|illustration) by)\b|©\s*\d{4}/i;

const PUBLISHER_LINE_PATTERN =
  /^(?:https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w.-]+\.\w+|edition\s+\d+|version\s+\d+|volume\s+\d+|isbn\b|published (?:in \d{4} )?by\b|imprint\b|typeset in\b)/i;

const TOC_ENTRY_PATTERN =
  /\.{3,}\s*\d*\b|·{3,}|_{4,}|^(?:chapter|part|section|book|appendix)\s+(?:[ivxlcdm]+|\d+)\b.{0,45}\b\d+$/i;

const STANDALONE_HEADING_PATTERN =
  /^(?:chapter\s+(?:[ivxlcdm]+|\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b.*|part\s+(?:[ivxlcdm]+|\d+|one|two|three)\b.*|prologue|epilogue|preface|foreword|introduction|table of contents|contents|acknowledgments|acknowledgements|dedication|title page)$/i;

const FRONT_MATTER_FILENAME_PATTERN =
  /^(?:cover|title|titlepage|half-?title|halftitle|copyright|colophon|toc|nav|contents|dedication|acknowledg|epigraph|frontmatter)\b/i;

const ABBREVIATIONS = new Set([
  'dr.',
  'mr.',
  'mrs.',
  'ms.',
  'prof.',
  'sr.',
  'jr.',
  'st.',
  'vs.',
  'etc.',
  'eg.',
  'e.g.',
  'ie.',
  'i.e.',
  'fig.',
  'no.',
  'vol.',
  'ch.',
  'pp.',
  'ed.',
  'u.s.',
  'u.k.',
]);

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function countLetters(text: string): number {
  const matches = text.match(/\p{L}/gu);
  return matches ? matches.length : 0;
}

export function cleanDescriptionText(raw: string): string {
  if (!raw) return '';

  // Decode outer HTML/XML escaping first in case metadata wraps tags as &lt;p&gt;...
  let text = decodeHtmlEntities(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<(?:br\s*\/?|\/(?:p|div|li|blockquote|dd|h[1-6]|tr))>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  // Second decode catches double-encoded entities revealed after tag stripping
  text = decodeHtmlEntities(text);

  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isLikelyProseOrNoise(
  raw: string,
  options?: { title?: string; author?: string; isMetadata?: boolean }
): boolean {
  const t = raw.replace(/\s+/g, ' ').trim();
  if (!t) return true;

  const lower = t.toLowerCase();
  const titleLower = options?.title?.trim().toLowerCase();
  const authorLower = options?.author?.trim().toLowerCase();
  if (titleLower && (lower === titleLower || lower === `${titleLower}.`)) {
    return true;
  }
  if (
    authorLower &&
    (lower === authorLower ||
      lower === `by ${authorLower}` ||
      lower === `${titleLower ?? ''} by ${authorLower}`.trim())
  ) {
    return true;
  }

  // Page numbers / Roman numerals
  if (/^(?:page\s*)?\d+\s*(?:of\s*\d+)?$|^[-–—]\s*\d+\s*[-–—]$|^[ivxlcdm]+\.?$/i.test(t)) {
    return true;
  }

  if (BOILERPLATE_PATTERN.test(t) || PUBLISHER_LINE_PATTERN.test(t)) {
    return true;
  }

  if (TOC_ENTRY_PATTERN.test(t)) {
    return true;
  }

  if (STANDALONE_HEADING_PATTERN.test(t) && countWords(t) <= 8) {
    return true;
  }

  const letters = countLetters(t);
  const nonSpace = t.replace(/\s+/g, '').length;
  const words = countWords(t);

  if (options?.isMetadata) {
    return words < 4 || letters < 15;
  }

  // Reject garbled OCR or symbol-heavy artifacts
  if (letters < 14 || (nonSpace > 20 && letters / nonSpace < 0.5)) {
    return true;
  }

  // Reject short label/heading fragments without sentence punctuation
  if (words < 7 && !/[.!?]$/.test(t)) {
    return true;
  }

  // Reject all-caps banner titles
  const upperChars = (t.match(/[A-Z]/g) ?? []).length;
  if (letters > 10 && upperChars / letters > 0.78 && !/[.!?]$/.test(t)) {
    return true;
  }

  return false;
}

export function splitIntoSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const words = normalized.split(' ');
  const sentences: string[] = [];
  let current: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    current.push(word);

    const strippedRight = word.replace(/["”’)\]]+$/g, '');
    const lowerToken = strippedRight.toLowerCase();
    const endsSentence = /[.!?]$/.test(strippedRight);

    if (!endsSentence) continue;
    if (ABBREVIATIONS.has(lowerToken)) continue;
    // Skip single-letter middle initials like "J." unless end of text
    if (/^[A-Za-z]\.$/.test(strippedRight) && i < words.length - 1) continue;

    const nextWord = words[i + 1];
    if (
      !nextWord ||
      /^[“"‘'(]?[A-Z0-9\p{Lu}]/u.test(nextWord)
    ) {
      sentences.push(current.join(' '));
      current = [];
    }
  }

  if (current.length > 0) {
    sentences.push(current.join(' '));
  }

  return sentences.map((s) => s.trim()).filter(Boolean);
}

function truncateAtWordBoundary(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) return text.trim();
  const sliced = words.slice(0, maxWords).join(' ').replace(/[,:;—–-]+$/, '');
  return `${sliced}…`;
}

/**
 * Produces a clean 2–3 sentence (~30–60 word) description from candidate text blocks,
 * filtering out copyright boilerplate, table-of-contents lines, and noise.
 */
export function buildConciseDescription(
  blocks: string[],
  options?: { title?: string; author?: string; isMetadata?: boolean }
): string {
  const isMeta = Boolean(options?.isMetadata);
  const candidateSentences: string[] = [];

  for (const rawBlock of blocks) {
    const cleaned = cleanDescriptionText(rawBlock);
    if (!cleaned) continue;

    const paragraphs = cleaned.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
      if (isLikelyProseOrNoise(para, options)) continue;

      const sentences = splitIntoSentences(para);
      for (const s of sentences) {
        if (isLikelyProseOrNoise(s, options)) continue;
        candidateSentences.push(s);
        if (candidateSentences.length >= 10) break;
      }
      if (candidateSentences.length >= 10) break;
    }
    if (candidateSentences.length >= 10) break;
  }

  if (candidateSentences.length === 0) return '';

  const chosen: string[] = [];
  let totalWords = 0;

  for (const sentence of candidateSentences) {
    const w = countWords(sentence);
    if (chosen.length === 0) {
      if (w > 64) {
        return truncateAtWordBoundary(sentence, 55);
      }
      chosen.push(sentence);
      totalWords += w;
      continue;
    }

    if (chosen.length >= 3) break;
    if (chosen.length === 2 && totalWords >= 32) break;
    if (totalWords + w > 68 && totalWords >= 22) break;
    if (chosen.length === 2 && totalWords >= 26 && totalWords + w > 60) break;

    chosen.push(sentence);
    totalWords += w;
  }

  let result = chosen.join(' ').trim();
  const finalWords = countWords(result);

  if (isMeta) {
    if (finalWords < 4 || countLetters(result) < 16) return '';
    return result;
  }

  if (finalWords < 8 || countLetters(result) < 35) {
    return '';
  }

  // Ensure terminal punctuation when excerpt ends cleanly
  if (!/[.!?…]$/.test(result)) {
    result = `${result}.`;
  }

  return result;
}

/**
 * Reconstructs clean paragraph strings from PDF.js text content items by Y-line
 * clustering and paragraph-gap detection across up to the first `maxPages` pages.
 */
export function reconstructPdfPageParagraphs(
  items: ReadonlyArray<{
    str?: string;
    transform?: number[];
    height?: number;
    hasEOL?: boolean;
  }>,
  pageHeight?: number
): string[] {
  const lines: Array<{ text: string; y: number; height: number }> = [];
  let curLineText = '';
  let curY: number | null = null;
  let curH = 12;

  const flushLine = () => {
    const cleaned = curLineText.replace(/\s+/g, ' ').trim();
    if (cleaned && curY !== null) {
      // Skip top/bottom running headers & page numbers when viewport bounds known
      const inRunningMargin =
        typeof pageHeight === 'number' &&
        pageHeight > 200 &&
        (curY > pageHeight * 0.94 || curY < pageHeight * 0.06);
      const isBareMarginStamp =
        inRunningMargin && countWords(cleaned) <= 5 && !/[.!?]$/.test(cleaned);
      if (!isBareMarginStamp) {
        lines.push({ text: cleaned, y: curY, height: curH });
      }
    }
    curLineText = '';
  };

  for (const item of items) {
    const str = typeof item.str === 'string' ? item.str : '';
    if (!str.trim() && !item.hasEOL) {
      if (curLineText && !curLineText.endsWith(' ')) {
        curLineText += ' ';
      }
      continue;
    }

    const y: number =
      Array.isArray(item.transform) && typeof item.transform[5] === 'number'
        ? item.transform[5]
        : curY ?? 0;
    const h = Math.max(
      8,
      item.height ||
        (Array.isArray(item.transform) ? Math.abs(item.transform[3] ?? 12) : 12) ||
        12
    );

    if (curY !== null && Math.abs(y - curY) > Math.max(4, h * 0.55)) {
      flushLine();
      curY = y;
      curH = h;
    } else if (curY === null) {
      curY = y;
      curH = h;
    }

    if (
      curLineText &&
      !curLineText.endsWith(' ') &&
      !curLineText.endsWith('-') &&
      str &&
      !str.startsWith(' ')
    ) {
      curLineText += ' ';
    }
    curLineText += str;

    if (item.hasEOL) {
      flushLine();
      curY = null;
    }
  }
  flushLine();

  if (lines.length === 0) return [];

  const paragraphs: string[] = [];
  let para = lines[0].text;
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const curr = lines[i];
    const gapY = Math.abs(prev.y - curr.y);
    const avgH = Math.max(10, (prev.height + curr.height) / 2);

    const endsSentence = /[.!?]["”’)\]]*$/.test(para);
    const largeVerticalGap = gapY > avgH * 1.65;

    if (largeVerticalGap || (gapY > avgH * 1.15 && endsSentence && countWords(para) >= 18)) {
      paragraphs.push(para);
      para = curr.text;
    } else if (para.endsWith('-') && /^[a-z]/.test(curr.text)) {
      para = `${para.slice(0, -1)}${curr.text}`;
    } else {
      para = `${para} ${curr.text}`;
    }
  }
  if (para) paragraphs.push(para);

  return paragraphs;
}

/**
 * Extracts clean opening paragraphs from an opened PDF.js document without scanning
 * the entire file (stops early once ~140 meaningful words or 6 pages are inspected).
 */
export async function extractPdfDescription(params: {
  pdfDoc: PDFDocumentProxy;
  title?: string;
  author?: string;
  metadataSubject?: string;
  metadataDescription?: string;
  maxPages?: number;
}): Promise<string> {
  const {
    pdfDoc,
    title,
    author,
    metadataSubject,
    metadataDescription,
    maxPages = 6,
  } = params;

  const pageLimit = Math.min(pdfDoc.numPages, maxPages);
  const collectedBlocks: string[] = [];
  let accumulatedWords = 0;

  for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
    let page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;
    try {
      page = await pdfDoc.getPage(pageNum);
      const vp = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const paragraphs = reconstructPdfPageParagraphs(
        content.items as Array<{
          str?: string;
          transform?: number[];
          height?: number;
          hasEOL?: boolean;
        }>,
        vp.height
      );

      for (const para of paragraphs) {
        if (isLikelyProseOrNoise(para, { title, author })) continue;
        collectedBlocks.push(para);
        accumulatedWords += countWords(para);
      }
      if (accumulatedWords >= 140) break;
    } catch {
      // Continue remaining opening pages
    } finally {
      try {
        page?.cleanup();
      } catch {
        // Ignore
      }
    }
  }

  const fromPages = buildConciseDescription(collectedBlocks, { title, author });
  if (fromPages) return fromPages;

  // Fallback to existing PDF metadata Subject / Description when page text is sparse/image-only
  const metaCandidates = [metadataDescription, metadataSubject].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0
  );
  if (metaCandidates.length > 0) {
    return buildConciseDescription(metaCandidates, {
      title,
      author,
      isMetadata: true,
    });
  }

  return '';
}

function extractBlocksFromXhtmlDoc(root: Document | Element | null | undefined): string[] {
  if (!root) return [];
  const blocks: string[] = [];
  const docEl =
    'documentElement' in root && root.documentElement
      ? root.documentElement
      : (root as Element);

  if (!docEl || typeof docEl.querySelectorAll !== 'function') {
    const raw = docEl?.textContent?.trim();
    return raw ? [raw] : [];
  }

  const els = docEl.querySelectorAll('p, blockquote, dd');
  for (const el of Array.from(els)) {
    if (el.closest('nav, header, footer, script, style')) continue;
    const text = el.textContent?.replace(/\s+/g, ' ').trim();
    if (text) blocks.push(text);
  }

  if (blocks.length === 0) {
    const body = docEl.querySelector('body') ?? docEl;
    const cloneText = body.textContent?.trim();
    if (cloneText) blocks.push(cloneText);
  }

  return blocks;
}

/**
 * Extracts a concise description from an opened EPUB: uses meaningful OPUB/OPF
 * description metadata first, otherwise extracts opening prose from spine sections.
 */
export async function extractEpubDescription(params: {
  book: EpubBook;
  rawMetaDescription?: string;
  title?: string;
  author?: string;
  maxSections?: number;
}): Promise<string> {
  const {
    book,
    rawMetaDescription,
    title,
    author,
    maxSections = 6,
  } = params;

  if (rawMetaDescription && rawMetaDescription.trim()) {
    const fromMeta = buildConciseDescription([rawMetaDescription], {
      title,
      author,
      isMetadata: true,
    });
    if (fromMeta) return fromMeta;
  }

  const spineItems = (
    (book.spine as unknown as {
      spineItems?: Array<{
        href?: string;
        idref?: string;
        linear?: string;
        load: (loader: unknown) => Promise<Element>;
        unload?: () => void;
        document?: Document;
        contents?: Element;
      }>;
    })?.spineItems ?? []
  ).filter(Boolean);

  if (spineItems.length === 0) return '';

  const linearItems = spineItems.filter((item) => item.linear !== 'no');
  const pool = linearItems.length > 0 ? linearItems : spineItems;

  const prioritized = [
    ...pool.filter((item) => {
      const baseName = (item.href?.split('/').pop() ?? item.idref ?? '')
        .replace(/\.[^.]+$/, '')
        .trim();
      return !FRONT_MATTER_FILENAME_PATTERN.test(baseName);
    }),
    ...pool.filter((item) => {
      const baseName = (item.href?.split('/').pop() ?? item.idref ?? '')
        .replace(/\.[^.]+$/, '')
        .trim();
      return FRONT_MATTER_FILENAME_PATTERN.test(baseName);
    }),
  ];

  const blocks: string[] = [];
  let accumulatedWords = 0;
  let inspected = 0;

  for (const item of prioritized) {
    if (inspected >= maxSections || accumulatedWords >= 140) break;
    inspected += 1;
    try {
      const loaded = await item.load(book.load.bind(book));
      const extracted = extractBlocksFromXhtmlDoc(item.document ?? loaded);
      for (const b of extracted) {
        if (isLikelyProseOrNoise(b, { title, author })) continue;
        blocks.push(b);
        accumulatedWords += countWords(b);
      }
    } catch {
      // Ignore unreadable section and continue
    } finally {
      try {
        item.unload?.();
      } catch {
        // Ignore
      }
    }
  }

  const extractedDesc = buildConciseDescription(blocks, { title, author });
  if (extractedDesc) return extractedDesc;

  if (rawMetaDescription && rawMetaDescription.trim()) {
    return buildConciseDescription([rawMetaDescription], {
      title,
      author,
      isMetadata: true,
    });
  }

  return '';
}
