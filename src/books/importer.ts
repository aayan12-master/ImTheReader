import type { BookFormat, BookRecord } from '../types';
import {
  getAllBooks,
  getBookFileBuffer,
  saveBookWithFileAndAttachPending,
  updateBookRecord,
} from '../storage/db';
import { generateEditorialCoverDataUrl } from './coverArt';
import {
  cleanDescriptionText,
  extractEpubDescription,
} from './description';
import { detectFormat } from './formats';
import { computeSha256Hex } from './fingerprint';
import { parseTxtBook } from './txtParser';

export { detectFormat };

export interface ImportProgress {
  fileName: string;
  percent: number;
  stage: string;
}

export type ImportBookFileResult =
  | { status: 'added'; book: BookRecord; attachedPending?: boolean }
  | { status: 'duplicate'; book: BookRecord };

const MAX_FILE_BYTES = 150 * 1024 * 1024; // 150 MB

function cleanFileTitle(fileName: string): string {
  return fileName
    .replace(/\.(epub|txt)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function blobUrlToDataUrl(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch {
    return undefined;
  }
}

async function extractEpubDetails(
  buffer: ArrayBuffer,
  fallbackTitle: string
): Promise<{
  title: string;
  author: string;
  description: string;
  language?: string;
  publisher?: string;
  chapterCount: number;
  coverDataUrl?: string;
}> {
  const { default: ePub } = await import('epubjs');
  const book = ePub(buffer);
  try {
    await book.ready;
    const meta = await book.loaded.metadata;
    const nav = await book.loaded.navigation;

    let coverDataUrl: string | undefined;
    try {
      const coverUrl = await book.coverUrl();
      if (coverUrl) {
        coverDataUrl = await blobUrlToDataUrl(coverUrl);
      }
    } catch {
      coverDataUrl = undefined;
    }

    const title = cleanDescriptionText(meta?.title ?? '') || fallbackTitle;
    const author = cleanDescriptionText(meta?.creator ?? '') || 'Unknown Author';
    const description = await extractEpubDescription({
      book,
      rawMetaDescription: meta?.description,
      title,
      author,
    });
    const chapterCount =
      nav?.toc?.length || (book.spine as unknown as { length?: number })?.length || 1;

    return {
      title,
      author,
      description,
      language: meta?.language || undefined,
      publisher: meta?.publisher || undefined,
      chapterCount,
      coverDataUrl,
    };
  } finally {
    try {
      book.destroy();
    } catch {
      // Ignore cleanup failures
    }
  }
}

async function findMatchingExistingBookByHash(params: {
  sha256: string;
  fileSize: number;
  format: BookFormat;
  knownBooks?: BookRecord[];
}): Promise<BookRecord | undefined> {
  const { sha256, fileSize, format, knownBooks } = params;
  const targetHash = sha256.toLowerCase();

  const candidateList = knownBooks ?? (await getAllBooks());
  const candidates = new Map<string, BookRecord>();
  for (const b of candidateList) {
    candidates.set(b.id, b);
  }

  for (const book of candidates.values()) {
    if (book.contentSha256?.toLowerCase() === targetHash) {
      return book;
    }
  }

  // Fallback for legacy imported books lacking cached contentSha256
  for (const book of candidates.values()) {
    if (
      !book.contentSha256 &&
      book.fileSize === fileSize &&
      book.format === format
    ) {
      const existingBuf = await getBookFileBuffer(book.id);
      if (!existingBuf) continue;
      const computed = (await computeSha256Hex(existingBuf)).toLowerCase();
      await updateBookRecord({ ...book, contentSha256: computed }).catch(
        () => undefined
      );
      if (computed === targetHash) {
        return { ...book, contentSha256: computed };
      }
    }
  }

  return undefined;
}

export async function importBookFile(
  file: File,
  onProgress?: (progress: ImportProgress) => void,
  options?: { knownBooks?: BookRecord[] }
): Promise<ImportBookFileResult> {
  const format = detectFormat(file.name);
  if (!format) {
    throw new Error(
      `"${file.name}" is not a supported format. Please select an .epub or .txt file.`
    );
  }

  if (file.size === 0) {
    throw new Error(`"${file.name}" is empty and cannot be imported.`);
  }

  if (file.size > MAX_FILE_BYTES) {
    throw new Error(
      `"${file.name}" exceeds the 150 MB local storage guard.`
    );
  }

  onProgress?.({
    fileName: file.name,
    percent: 20,
    stage: 'Reading file bytes',
  });

  const buffer = await file.arrayBuffer();
  const contentSha256 = await computeSha256Hex(buffer);

  const duplicateBook = await findMatchingExistingBookByHash({
    sha256: contentSha256,
    fileSize: buffer.byteLength,
    format,
    knownBooks: options?.knownBooks,
  });

  if (duplicateBook) {
    onProgress?.({
      fileName: file.name,
      percent: 100,
      stage: 'Already in library',
    });
    return { status: 'duplicate', book: duplicateBook };
  }

  const fallbackTitle = cleanFileTitle(file.name) || 'Untitled Book';
  const id = `book-${crypto.randomUUID()}`;
  const now = Date.now();

  onProgress?.({
    fileName: file.name,
    percent: 55,
    stage: `Inspecting ${format.toUpperCase()} structure`,
  });

  let title = fallbackTitle;
  let author = 'Unknown Author';
  let description = '';
  let language: string | undefined;
  let publisher: string | undefined;
  let pageCount: number | undefined;
  let chapterCount: number | undefined;
  let estimatedMinutes: number | undefined;
  let coverDataUrl: string | undefined;
  let mimeType = 'application/octet-stream';

  if (format === 'epub') {
    mimeType = 'application/epub+zip';
    const details = await extractEpubDetails(buffer.slice(0), fallbackTitle);
    title = details.title;
    author = details.author;
    description = details.description;
    language = details.language;
    publisher = details.publisher;
    chapterCount = details.chapterCount;
    estimatedMinutes = Math.max(15, chapterCount * 14);
    coverDataUrl = details.coverDataUrl;
  } else {
    mimeType = 'text/plain;charset=utf-8';
    const text = new TextDecoder('utf-8').decode(buffer);
    const parsed = parseTxtBook(text, fallbackTitle);
    title = parsed.title;
    author = 'Local Text Document';
    description =
      parsed.excerpt ||
      'Imported plain-text edition formatted for comfortable reading.';
    chapterCount = parsed.chapters.length;
    pageCount = Math.max(1, Math.ceil(parsed.totalWords / 280));
    estimatedMinutes = parsed.estimatedMinutes;
  }

  if (!coverDataUrl) {
    coverDataUrl = generateEditorialCoverDataUrl({
      title,
      author,
      category: format.toUpperCase(),
    });
  }

  const record: BookRecord = {
    id,
    title,
    author,
    description,
    categories: ['Imported', format.toUpperCase()],
    format,
    language,
    publisher,
    fileSize: buffer.byteLength,
    contentSha256,
    pageCount,
    chapterCount,
    estimatedMinutes,
    coverDataUrl,
    status: 'want_to_read',
    isFavorite: false,
    personalNotes: '',
    addedAt: now,
    progress: {
      percentage: 0,
      label: 'Not started',
    },
    readingSeconds: 0,
  };

  onProgress?.({
    fileName: file.name,
    percent: 88,
    stage: 'Saving locally to IndexedDB',
  });

  const attachResult = await saveBookWithFileAndAttachPending(
    record,
    buffer,
    mimeType
  );

  onProgress?.({
    fileName: file.name,
    percent: 100,
    stage: attachResult.attachedPending
      ? 'Ready to read (synced state attached)'
      : 'Ready to read',
  });

  return {
    status: 'added',
    book: attachResult.book,
    attachedPending: attachResult.attachedPending,
  };
}
