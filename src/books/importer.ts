import type { BookRecord } from '../types';
import { saveBookWithFile } from '../storage/db';
import { generateEditorialCoverDataUrl } from './coverArt';
import { extractEpubDescription, extractPdfDescription } from './description';
import { detectFormat } from './formats';
import { computeSha256Hex } from './fingerprint';
import { ensurePdfWorker } from './pdfWorker';
import { parseTxtBook } from './txtParser';

export { detectFormat };

export interface ImportProgress {
  fileName: string;
  percent: number;
  stage: string;
}

const MAX_FILE_BYTES = 150 * 1024 * 1024; // 150 MB

function cleanFileTitle(fileName: string): string {
  return fileName
    .replace(/\.(epub|pdf|txt)$/i, '')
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

    const title = meta?.title?.trim() || fallbackTitle;
    const author = meta?.creator?.trim() || 'Unknown Author';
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

async function extractPdfDetails(
  buffer: ArrayBuffer,
  fallbackTitle: string
): Promise<{
  title: string;
  author: string;
  description: string;
  pageCount: number;
  coverDataUrl?: string;
}> {
  const pdfjs = await ensurePdfWorker();
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) });
  const pdfDoc = await loadingTask.promise;

  try {
    const metaResult = await pdfDoc.getMetadata().catch(() => null);
    const info = (metaResult?.info ?? {}) as Record<string, unknown>;
    const rawTitle =
      typeof info.Title === 'string' && info.Title.trim()
        ? info.Title.trim()
        : fallbackTitle;
    const rawAuthor =
      typeof info.Author === 'string' && info.Author.trim()
        ? info.Author.trim()
        : 'Unknown Author';
    const rawSubject =
      typeof info.Subject === 'string' && info.Subject.trim()
        ? info.Subject.trim()
        : undefined;
    const xmpDesc = metaResult?.metadata?.get?.('dc:description');
    const metadataDescription =
      typeof xmpDesc === 'string' && xmpDesc.trim() ? xmpDesc.trim() : undefined;

    const description = await extractPdfDescription({
      pdfDoc,
      title: rawTitle,
      author: rawAuthor,
      metadataSubject: rawSubject,
      metadataDescription,
    });

    let coverDataUrl: string | undefined;
    try {
      const page = await pdfDoc.getPage(1);
      const baseVp = page.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 420 / Math.max(1, baseVp.width));
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, viewport }).promise;
        coverDataUrl = canvas.toDataURL('image/jpeg', 0.84);
      }
      page.cleanup();
    } catch {
      coverDataUrl = undefined;
    }

    return {
      title: rawTitle,
      author: rawAuthor,
      description,
      pageCount: pdfDoc.numPages,
      coverDataUrl,
    };
  } finally {
    await pdfDoc.destroy().catch(() => undefined);
  }
}

export async function importBookFile(
  file: File,
  onProgress?: (progress: ImportProgress) => void
): Promise<BookRecord> {
  const format = detectFormat(file.name);
  if (!format) {
    throw new Error(
      `"${file.name}" is not a supported format. Please select an .epub, .pdf, or .txt file.`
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
  } else if (format === 'pdf') {
    mimeType = 'application/pdf';
    const details = await extractPdfDetails(buffer.slice(0), fallbackTitle);
    title = details.title;
    author = details.author;
    description = details.description;
    pageCount = details.pageCount;
    estimatedMinutes = Math.max(5, details.pageCount * 2);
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

  await saveBookWithFile(record, buffer, mimeType);

  onProgress?.({
    fileName: file.name,
    percent: 100,
    stage: 'Ready to read',
  });

  return record;
}
