import type {
  AccessibilitySettings,
  AppSettings,
  BookFormat,
  BookLocation,
  BookRecord,
  Bookmark,
  ColumnWidthId,
  EpubFlowMode,
  FontFamilyId,
  Highlight,
  HighlightColorId,
  PdfHighlightRect,
  PdfViewMode,
  ReaderSettings,
  ReadingGoals,
  ReadingSession,
  ReadingStatus,
  ReadingThemeId,
  TextAlignId,
  WebsiteAppearance,
} from '../types';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_READER_SETTINGS,
} from '../storage/preferences';
import {
  COLUMN_WIDTH_MAP,
  FONT_FAMILY_OPTIONS,
  READING_THEMES,
} from '../themes/readingThemes';
import { findDuplicateBookmark } from './bookmarks';
import { computeSha256Hex, isValidSha256Hex } from './fingerprint';
import { ensurePdfWorker } from './pdfWorker';
import { parseTxtBook, type ParsedTxtBook } from './txtParser';

export const BACKUP_APP_ID = 'ImTheReader';
export const BACKUP_VERSION = 1;
export const BACKUP_TYPE = 'reading-metadata-only';

export interface BackupBookIdentity {
  bookId: string;
  title: string;
  subtitle?: string;
  author: string;
  format: BookFormat;
  fileSize: number;
  addedAt: string;
  sha256: string;
}

export interface BackupBookProgress {
  status: ReadingStatus;
  isFavorite: boolean;
  personalNotes: string;
  readingSeconds: number;
  percentage: number;
  location: BookLocation;
  lastOpenedAt?: string;
  completedAt?: string;
}

export interface BackupBookmarkEntry {
  id: string;
  title: string;
  location: BookLocation;
  createdAt: string;
}

export type BackupHighlightAnchor =
  | { cfiRange: string }
  | { pageNumber: number; pdfRects: PdfHighlightRect[] }
  | { chapterIndex: number; startOffset: number; endOffset: number };

export interface BackupHighlightEntry {
  id: string;
  color: HighlightColorId;
  note: string;
  createdAt: string;
  updatedAt: string;
  locationLabel: string;
  percentage: number;
  anchor: BackupHighlightAnchor;
}

export interface BackupSessionEntry {
  id: string;
  dateKey: string;
  seconds: number;
  startedAt: string;
  endedAt: string;
  isManual?: boolean;
}

export interface BackupBookEntry {
  identity: BackupBookIdentity;
  progress: BackupBookProgress;
  bookmarks: BackupBookmarkEntry[];
  highlights: BackupHighlightEntry[];
  sessions?: BackupSessionEntry[];
}

export interface ImTheReaderBackupV1 {
  app: typeof BACKUP_APP_ID;
  backupVersion: typeof BACKUP_VERSION;
  backupType: typeof BACKUP_TYPE;
  createdAt: string;
  preferences: AppSettings;
  books: BackupBookEntry[];
}

export type ProgressConflictChoice = 'keep_local' | 'use_backup';

export interface MatchedRestoreBook {
  backupEntry: BackupBookEntry;
  localBook: BookRecord;
  verifiedSha256: string;
  hasProgressConflict: boolean;
  localLastOpenedAt?: number;
  backupLastOpenedAt?: number;
  newBookmarks: BackupBookmarkEntry[];
  duplicateBookmarksCount: number;
  newHighlights: BackupHighlightEntry[];
  duplicateHighlightsCount: number;
  sessionsToMerge: BackupSessionEntry[];
}

export interface UnavailableRestoreBook {
  backupEntry: BackupBookEntry;
  sameTitleMismatch: boolean;
}

export interface BackupRestoreAnalysis {
  backup: ImTheReaderBackupV1;
  matched: MatchedRestoreBook[];
  unavailable: UnavailableRestoreBook[];
  sanitizedPreferences: AppSettings;
  backfilledChecksums: Array<{ bookId: string; sha256: string }>;
}

export interface BackupRestoreSummary {
  restoredBooksCount: number;
  restoredBookmarksCount: number;
  restoredHighlightsCount: number;
  restoredSessionsCount: number;
  keptLocalProgressCount: number;
  overwroteProgressCount: number;
  unavailableBooks: UnavailableRestoreBook[];
  preferencesRestored: boolean;
}

const VALID_FORMATS = new Set<BookFormat>(['epub', 'pdf', 'txt']);
const VALID_STATUSES = new Set<ReadingStatus>([
  'want_to_read',
  'currently_reading',
  'completed',
]);
const VALID_COLORS = new Set<HighlightColorId>([
  'amber',
  'terracotta',
  'sage',
  'periwinkle',
  'rose',
]);
const VALID_APPEARANCES = new Set<WebsiteAppearance>([
  'cream',
  'dark',
  'system',
]);
const VALID_FONTS = new Set<FontFamilyId>(FONT_FAMILY_OPTIONS.map((f) => f.id));
const VALID_THEMES = new Set<ReadingThemeId>(
  Object.keys(READING_THEMES) as ReadingThemeId[]
);
const VALID_WIDTHS = new Set<ColumnWidthId>(
  Object.keys(COLUMN_WIDTH_MAP) as ColumnWidthId[]
);
const VALID_ALIGNS = new Set<TextAlignId>(['left', 'justify']);
const VALID_EPUB_FLOWS = new Set<EpubFlowMode>(['paginated', 'scrolled']);
const VALID_PDF_MODES = new Set<PdfViewMode>(['single', 'continuous']);

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function toIsoTimestamp(ms?: number): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

export function parseIsoTimestamp(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function sanitizeBookLocation(raw: unknown): BookLocation {
  const obj = isPlainObject(raw) ? raw : {};
  const pct =
    typeof obj.percentage === 'number' && Number.isFinite(obj.percentage)
      ? clamp(Math.round(obj.percentage), 0, 100)
      : 0;

  const loc: BookLocation = { percentage: pct };

  if (typeof obj.cfi === 'string' && obj.cfi.trim()) {
    loc.cfi = obj.cfi.trim();
  }
  if (typeof obj.page === 'number' && Number.isFinite(obj.page) && obj.page >= 1) {
    loc.page = Math.round(obj.page);
  }
  if (
    typeof obj.totalPages === 'number' &&
    Number.isFinite(obj.totalPages) &&
    obj.totalPages >= 1
  ) {
    loc.totalPages = Math.round(obj.totalPages);
  }
  if (
    typeof obj.chapterIndex === 'number' &&
    Number.isFinite(obj.chapterIndex) &&
    obj.chapterIndex >= 0
  ) {
    loc.chapterIndex = Math.round(obj.chapterIndex);
  }
  if (
    typeof obj.paragraphIndex === 'number' &&
    Number.isFinite(obj.paragraphIndex) &&
    obj.paragraphIndex >= 0
  ) {
    loc.paragraphIndex = Math.round(obj.paragraphIndex);
  }
  if (
    typeof obj.charOffset === 'number' &&
    Number.isFinite(obj.charOffset) &&
    obj.charOffset >= 0
  ) {
    loc.charOffset = Math.round(obj.charOffset);
  }
  if (
    typeof obj.scrollRatio === 'number' &&
    Number.isFinite(obj.scrollRatio)
  ) {
    loc.scrollRatio = clamp(obj.scrollRatio, 0, 1);
  }
  if (typeof obj.label === 'string' && obj.label.trim()) {
    loc.label = obj.label.trim().slice(0, 160);
  }

  return loc;
}

function sanitizePdfRects(raw: unknown): PdfHighlightRect[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: PdfHighlightRect[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    const { left, top, width, height } = item;
    if (
      typeof left !== 'number' ||
      typeof top !== 'number' ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      return null;
    }
    out.push({
      left: clamp(left, 0, 1),
      top: clamp(top, 0, 1),
      width: clamp(width, 0, 1),
      height: clamp(height, 0, 1),
    });
  }
  return out;
}

export function sanitizePreferences(
  raw: unknown,
  fallback: AppSettings = DEFAULT_APP_SETTINGS
): AppSettings {
  const obj = isPlainObject(raw) ? raw : {};
  const rawReader = isPlainObject(obj.reader) ? obj.reader : {};
  const rawAcc = isPlainObject(obj.accessibility) ? obj.accessibility : {};
  const rawGoals = isPlainObject(obj.goals) ? obj.goals : {};

  const fbReader = fallback.reader ?? DEFAULT_READER_SETTINGS;
  const fbAcc = fallback.accessibility ?? DEFAULT_APP_SETTINGS.accessibility;
  const fbGoals = fallback.goals ?? DEFAULT_APP_SETTINGS.goals;

  const reader: ReaderSettings = {
    readingTheme: VALID_THEMES.has(rawReader.readingTheme as ReadingThemeId)
      ? (rawReader.readingTheme as ReadingThemeId)
      : fbReader.readingTheme,
    fontFamily: VALID_FONTS.has(rawReader.fontFamily as FontFamilyId)
      ? (rawReader.fontFamily as FontFamilyId)
      : fbReader.fontFamily,
    fontSize:
      typeof rawReader.fontSize === 'number' && Number.isFinite(rawReader.fontSize)
        ? clamp(Math.round(rawReader.fontSize), 14, 28)
        : fbReader.fontSize,
    lineHeight:
      typeof rawReader.lineHeight === 'number' &&
      Number.isFinite(rawReader.lineHeight)
        ? clamp(Number(rawReader.lineHeight.toFixed(2)), 1.3, 2.2)
        : fbReader.lineHeight,
    letterSpacing:
      typeof rawReader.letterSpacing === 'number' &&
      Number.isFinite(rawReader.letterSpacing)
        ? clamp(Number(rawReader.letterSpacing.toFixed(2)), -0.02, 0.08)
        : fbReader.letterSpacing,
    paragraphSpacing:
      typeof rawReader.paragraphSpacing === 'number' &&
      Number.isFinite(rawReader.paragraphSpacing)
        ? clamp(Number(rawReader.paragraphSpacing.toFixed(1)), 0.5, 2.0)
        : fbReader.paragraphSpacing,
    columnWidth: VALID_WIDTHS.has(rawReader.columnWidth as ColumnWidthId)
      ? (rawReader.columnWidth as ColumnWidthId)
      : fbReader.columnWidth,
    textAlign: VALID_ALIGNS.has(rawReader.textAlign as TextAlignId)
      ? (rawReader.textAlign as TextAlignId)
      : fbReader.textAlign,
    epubFlow: VALID_EPUB_FLOWS.has(rawReader.epubFlow as EpubFlowMode)
      ? (rawReader.epubFlow as EpubFlowMode)
      : fbReader.epubFlow,
    pdfMode: VALID_PDF_MODES.has(rawReader.pdfMode as PdfViewMode)
      ? (rawReader.pdfMode as PdfViewMode)
      : fbReader.pdfMode,
    pdfScale:
      typeof rawReader.pdfScale === 'number' && Number.isFinite(rawReader.pdfScale)
        ? clamp(Number(rawReader.pdfScale.toFixed(2)), 0.6, 2.2)
        : fbReader.pdfScale,
    pdfAdaptTheme:
      typeof rawReader.pdfAdaptTheme === 'boolean'
        ? rawReader.pdfAdaptTheme
        : fbReader.pdfAdaptTheme,
    autoHideToolbar:
      typeof rawReader.autoHideToolbar === 'boolean'
        ? rawReader.autoHideToolbar
        : fbReader.autoHideToolbar,
  };

  const accessibility: AccessibilitySettings = {
    reducedMotion:
      typeof rawAcc.reducedMotion === 'boolean'
        ? rawAcc.reducedMotion
        : fbAcc.reducedMotion,
    highContrastFocus:
      typeof rawAcc.highContrastFocus === 'boolean'
        ? rawAcc.highContrastFocus
        : fbAcc.highContrastFocus,
    largerTouchTargets:
      typeof rawAcc.largerTouchTargets === 'boolean'
        ? rawAcc.largerTouchTargets
        : fbAcc.largerTouchTargets,
    announcePageChanges:
      typeof rawAcc.announcePageChanges === 'boolean'
        ? rawAcc.announcePageChanges
        : fbAcc.announcePageChanges,
  };

  const goals: ReadingGoals = {
    dailyMinutes:
      typeof rawGoals.dailyMinutes === 'number' &&
      Number.isFinite(rawGoals.dailyMinutes)
        ? clamp(Math.round(rawGoals.dailyMinutes), 5, 360)
        : fbGoals.dailyMinutes,
    yearlyBooks:
      typeof rawGoals.yearlyBooks === 'number' &&
      Number.isFinite(rawGoals.yearlyBooks)
        ? clamp(Math.round(rawGoals.yearlyBooks), 1, 365)
        : fbGoals.yearlyBooks,
  };

  return {
    readerName:
      typeof obj.readerName === 'string' && obj.readerName.trim()
        ? obj.readerName.trim().slice(0, 60)
        : fallback.readerName,
    websiteAppearance: VALID_APPEARANCES.has(
      obj.websiteAppearance as WebsiteAppearance
    )
      ? (obj.websiteAppearance as WebsiteAppearance)
      : fallback.websiteAppearance,
    libraryView:
      obj.libraryView === 'grid' || obj.libraryView === 'list'
        ? obj.libraryView
        : fallback.libraryView,
    reader,
    accessibility,
    goals,
  };
}

function serializeHighlightAnchor(hl: Highlight): BackupHighlightAnchor | null {
  if (hl.cfiRange && hl.cfiRange.trim()) {
    return { cfiRange: hl.cfiRange.trim() };
  }
  if (
    hl.pageNumber !== undefined &&
    hl.pdfRects &&
    hl.pdfRects.length > 0
  ) {
    return {
      pageNumber: hl.pageNumber,
      pdfRects: hl.pdfRects.map((r) => ({
        left: Number(r.left.toFixed(6)),
        top: Number(r.top.toFixed(6)),
        width: Number(r.width.toFixed(6)),
        height: Number(r.height.toFixed(6)),
      })),
    };
  }
  if (
    hl.chapterIndex !== undefined &&
    hl.startOffset !== undefined &&
    hl.endOffset !== undefined
  ) {
    return {
      chapterIndex: hl.chapterIndex,
      startOffset: hl.startOffset,
      endOffset: hl.endOffset,
    };
  }
  return null;
}

/**
 * Builds a portable, local-only metadata backup JSON object without any
 * ebook binaries, cover data URLs, caches, or extracted book passage text.
 */
export async function buildBackupPayload(params: {
  books: BookRecord[];
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
  settings: AppSettings;
  getFileBuffer: (bookId: string) => Promise<ArrayBuffer | undefined>;
}): Promise<{
  payload: ImTheReaderBackupV1;
  backfilledChecksums: Array<{ bookId: string; sha256: string }>;
}> {
  const { books, bookmarks, highlights, sessions, settings, getFileBuffer } =
    params;

  const backfilledChecksums: Array<{ bookId: string; sha256: string }> = [];
  const bookEntries: BackupBookEntry[] = [];

  const bookmarksByBook = new Map<string, Bookmark[]>();
  for (const bm of bookmarks) {
    const arr = bookmarksByBook.get(bm.bookId);
    if (arr) arr.push(bm);
    else bookmarksByBook.set(bm.bookId, [bm]);
  }
  const highlightsByBook = new Map<string, Highlight[]>();
  for (const hl of highlights) {
    const arr = highlightsByBook.get(hl.bookId);
    if (arr) arr.push(hl);
    else highlightsByBook.set(hl.bookId, [hl]);
  }
  const sessionsByBook = new Map<string, ReadingSession[]>();
  for (const s of sessions) {
    if (s.seconds <= 0) continue;
    const arr = sessionsByBook.get(s.bookId);
    if (arr) arr.push(s);
    else sessionsByBook.set(s.bookId, [s]);
  }

  for (const book of books) {
    let sha256: string | undefined = isValidSha256Hex(book.contentSha256)
      ? book.contentSha256.toLowerCase()
      : undefined;

    if (!sha256) {
      const buffer = await getFileBuffer(book.id);
      if (buffer) {
        sha256 = await computeSha256Hex(buffer);
        backfilledChecksums.push({ bookId: book.id, sha256 });
      }
    }

    if (!sha256) {
      throw new Error(
        `Cannot compute SHA-256 fingerprint for "${book.title}" because its local file bytes could not be read.`
      );
    }

    const bookBookmarks: BackupBookmarkEntry[] = (
      bookmarksByBook.get(book.id) ?? []
    ).map((bm) => ({
      id: bm.id,
      title: bm.title,
      location: sanitizeBookLocation(bm.location),
      createdAt: toIsoTimestamp(bm.createdAt) ?? new Date().toISOString(),
    }));

    const bookHighlights: BackupHighlightEntry[] = [];
    for (const hl of highlightsByBook.get(book.id) ?? []) {
      const anchor = serializeHighlightAnchor(hl);
      if (!anchor) continue;
      bookHighlights.push({
        id: hl.id,
        color: hl.color,
        note: hl.note ?? '',
        createdAt: toIsoTimestamp(hl.createdAt) ?? new Date().toISOString(),
        updatedAt:
          toIsoTimestamp(hl.updatedAt) ??
          toIsoTimestamp(hl.createdAt) ??
          new Date().toISOString(),
        locationLabel: hl.locationLabel,
        percentage: clamp(Math.round(hl.percentage), 0, 100),
        anchor,
      });
    }

    const bookSessions: BackupSessionEntry[] = (
      sessionsByBook.get(book.id) ?? []
    ).map((s) => ({
      id: s.id,
      dateKey: s.dateKey,
      seconds: Math.round(s.seconds),
      startedAt: toIsoTimestamp(s.startedAt) ?? new Date().toISOString(),
      endedAt: toIsoTimestamp(s.endedAt) ?? new Date().toISOString(),
      ...(s.isManual ? { isManual: true } : {}),
    }));

    const entry: BackupBookEntry = {
      identity: {
        bookId: book.id,
        title: book.title,
        ...(book.subtitle ? { subtitle: book.subtitle } : {}),
        author: book.author,
        format: book.format,
        fileSize: book.fileSize,
        addedAt: toIsoTimestamp(book.addedAt) ?? new Date().toISOString(),
        sha256,
      },
      progress: {
        status: book.status,
        isFavorite: book.isFavorite,
        personalNotes: book.personalNotes ?? '',
        readingSeconds: Math.max(0, Math.round(book.readingSeconds ?? 0)),
        percentage: clamp(Math.round(book.progress.percentage ?? 0), 0, 100),
        location: sanitizeBookLocation(book.progress),
        ...(toIsoTimestamp(book.lastOpenedAt)
          ? { lastOpenedAt: toIsoTimestamp(book.lastOpenedAt) }
          : {}),
        ...(toIsoTimestamp(book.completedAt)
          ? { completedAt: toIsoTimestamp(book.completedAt) }
          : {}),
      },
      bookmarks: bookBookmarks,
      highlights: bookHighlights,
      ...(bookSessions.length > 0 ? { sessions: bookSessions } : {}),
    };

    bookEntries.push(entry);
  }

  return {
    payload: {
      app: BACKUP_APP_ID,
      backupVersion: BACKUP_VERSION,
      backupType: BACKUP_TYPE,
      createdAt: new Date().toISOString(),
      preferences: sanitizePreferences(settings),
      books: bookEntries,
    },
    backfilledChecksums,
  };
}

function validateHighlightAnchor(
  raw: unknown,
  format: BookFormat
): BackupHighlightAnchor | null {
  if (!isPlainObject(raw)) return null;
  if (format === 'epub') {
    if (typeof raw.cfiRange === 'string' && raw.cfiRange.trim()) {
      return { cfiRange: raw.cfiRange.trim() };
    }
    return null;
  }
  if (format === 'pdf') {
    const rects = sanitizePdfRects(raw.pdfRects);
    if (
      typeof raw.pageNumber === 'number' &&
      Number.isFinite(raw.pageNumber) &&
      raw.pageNumber >= 1 &&
      rects
    ) {
      return {
        pageNumber: Math.round(raw.pageNumber),
        pdfRects: rects,
      };
    }
    return null;
  }
  if (
    typeof raw.chapterIndex === 'number' &&
    Number.isFinite(raw.chapterIndex) &&
    raw.chapterIndex >= 0 &&
    typeof raw.startOffset === 'number' &&
    Number.isFinite(raw.startOffset) &&
    raw.startOffset >= 0 &&
    typeof raw.endOffset === 'number' &&
    Number.isFinite(raw.endOffset) &&
    raw.endOffset > raw.startOffset
  ) {
    return {
      chapterIndex: Math.round(raw.chapterIndex),
      startOffset: Math.round(raw.startOffset),
      endOffset: Math.round(raw.endOffset),
    };
  }
  return null;
}

/**
 * Parses and strictly validates an imported backup JSON string.
 * Rejects malformed JSON, wrong app markers, unsupported versions, and ebook payloads.
 */
export function parseAndValidateBackup(rawText: string): ImTheReaderBackupV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('The selected file is not valid JSON.');
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid backup structure. Expected a JSON object.');
  }

  if (parsed.app !== BACKUP_APP_ID) {
    throw new Error('This file is not an ImTheReader backup.');
  }

  if (parsed.backupVersion !== BACKUP_VERSION) {
    if (typeof parsed.backupVersion === 'number') {
      throw new Error(
        `Unsupported backup version (v${parsed.backupVersion}). This version of ImTheReader supports backup v${BACKUP_VERSION}.`
      );
    }
    throw new Error('Invalid or missing backupVersion in backup file.');
  }

  if (parsed.backupType !== BACKUP_TYPE) {
    throw new Error(
      `Unsupported backup type "${String(parsed.backupType ?? '')}". Expected "${BACKUP_TYPE}".`
    );
  }

  const FORBIDDEN_BINARY_KEYS = [
    'buffer',
    'fileBytes',
    'fileData',
    'bookFiles',
    'binary',
    'blob',
    'data',
    'rawText',
    'fullText',
  ] as const;

  const assertNoEmbeddedBinary = (
    obj: Record<string, unknown>,
    context: string
  ) => {
    for (const key of FORBIDDEN_BINARY_KEYS) {
      if (key in obj) {
        throw new Error(
          `Invalid backup: ${context} contains unexpected binary or book content field "${key}".`
        );
      }
    }
  };

  assertNoEmbeddedBinary(parsed, 'backup file');

  if (!Array.isArray(parsed.books)) {
    throw new Error('Invalid backup: "books" must be an array.');
  }

  if (!isPlainObject(parsed.preferences)) {
    throw new Error('Invalid backup: "preferences" object is missing.');
  }

  const createdAt =
    typeof parsed.createdAt === 'string' && parseIsoTimestamp(parsed.createdAt)
      ? new Date(parseIsoTimestamp(parsed.createdAt)!).toISOString()
      : new Date().toISOString();

  const validatedBooks: BackupBookEntry[] = [];

  for (let i = 0; i < parsed.books.length; i++) {
    const rawBook = parsed.books[i];
    if (!isPlainObject(rawBook)) {
      throw new Error(`Invalid book entry at index ${i}.`);
    }
    assertNoEmbeddedBinary(rawBook, `book entry "${String(i)}"`);

    const rawId = rawBook.identity;
    const rawProg = rawBook.progress;
    if (!isPlainObject(rawId) || !isPlainObject(rawProg)) {
      throw new Error(`Book entry ${i} is missing identity or progress metadata.`);
    }
    assertNoEmbeddedBinary(rawId, `book identity "${String(i)}"`);

    if (!VALID_FORMATS.has(rawId.format as BookFormat)) {
      throw new Error(
        `Book entry ${i} has unsupported format "${String(rawId.format)}".`
      );
    }
    if (!isValidSha256Hex(rawId.sha256)) {
      throw new Error(
        `Book entry "${String(rawId.title ?? i)}" is missing a valid SHA-256 content fingerprint.`
      );
    }
    if (typeof rawId.title !== 'string' || !rawId.title.trim()) {
      throw new Error(`Book entry ${i} is missing a valid title.`);
    }

    const format = rawId.format as BookFormat;
    const location = sanitizeBookLocation(rawProg.location);
    const pct =
      typeof rawProg.percentage === 'number' && Number.isFinite(rawProg.percentage)
        ? clamp(Math.round(rawProg.percentage), 0, 100)
        : location.percentage;
    location.percentage = pct;

    const status = VALID_STATUSES.has(rawProg.status as ReadingStatus)
      ? (rawProg.status as ReadingStatus)
      : 'want_to_read';

    const rawBookmarks = Array.isArray(rawBook.bookmarks)
      ? rawBook.bookmarks
      : [];
    const bookmarks: BackupBookmarkEntry[] = [];
    for (const bm of rawBookmarks) {
      if (!isPlainObject(bm) || !isPlainObject(bm.location)) continue;
      const bmLoc = sanitizeBookLocation(bm.location);
      const id =
        typeof bm.id === 'string' && bm.id.trim()
          ? bm.id.trim()
          : `bm-${crypto.randomUUID()}`;
      const title =
        typeof bm.title === 'string' && bm.title.trim()
          ? bm.title.trim().slice(0, 180)
          : bmLoc.label || `Bookmark at ${bmLoc.percentage}%`;
      bookmarks.push({
        id,
        title,
        location: bmLoc,
        createdAt:
          toIsoTimestamp(parseIsoTimestamp(bm.createdAt)) ??
          new Date().toISOString(),
      });
    }

    const rawHighlights = Array.isArray(rawBook.highlights)
      ? rawBook.highlights
      : [];
    const highlights: BackupHighlightEntry[] = [];
    for (const hl of rawHighlights) {
      if (!isPlainObject(hl)) continue;
      const anchor = validateHighlightAnchor(hl.anchor, format);
      if (!anchor) continue;
      const color = VALID_COLORS.has(hl.color as HighlightColorId)
        ? (hl.color as HighlightColorId)
        : 'terracotta';
      const id =
        typeof hl.id === 'string' && hl.id.trim()
          ? hl.id.trim()
          : `hl-${crypto.randomUUID()}`;
      const createdIso =
        toIsoTimestamp(parseIsoTimestamp(hl.createdAt)) ??
        new Date().toISOString();
      const updatedIso =
        toIsoTimestamp(parseIsoTimestamp(hl.updatedAt)) ?? createdIso;
      highlights.push({
        id,
        color,
        note: typeof hl.note === 'string' ? hl.note : '',
        createdAt: createdIso,
        updatedAt: updatedIso,
        locationLabel:
          typeof hl.locationLabel === 'string' && hl.locationLabel.trim()
            ? hl.locationLabel.trim().slice(0, 160)
            : format.toUpperCase(),
        percentage:
          typeof hl.percentage === 'number' && Number.isFinite(hl.percentage)
            ? clamp(Math.round(hl.percentage), 0, 100)
            : 0,
        anchor,
      });
    }

    const rawSessions = Array.isArray(rawBook.sessions) ? rawBook.sessions : [];
    const sessions: BackupSessionEntry[] = [];
    for (const ses of rawSessions) {
      if (!isPlainObject(ses)) continue;
      if (
        typeof ses.dateKey !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(ses.dateKey) ||
        typeof ses.seconds !== 'number' ||
        !Number.isFinite(ses.seconds) ||
        ses.seconds <= 0
      ) {
        continue;
      }
      sessions.push({
        id:
          typeof ses.id === 'string' && ses.id.trim()
            ? ses.id.trim()
            : `ses-${crypto.randomUUID()}`,
        dateKey: ses.dateKey,
        seconds: Math.round(ses.seconds),
        startedAt:
          toIsoTimestamp(parseIsoTimestamp(ses.startedAt)) ??
          new Date().toISOString(),
        endedAt:
          toIsoTimestamp(parseIsoTimestamp(ses.endedAt)) ??
          new Date().toISOString(),
        ...(ses.isManual ? { isManual: true } : {}),
      });
    }

    const lastOpenedIso = toIsoTimestamp(parseIsoTimestamp(rawProg.lastOpenedAt));
    const completedIso = toIsoTimestamp(parseIsoTimestamp(rawProg.completedAt));

    validatedBooks.push({
      identity: {
        bookId:
          typeof rawId.bookId === 'string' && rawId.bookId.trim()
            ? rawId.bookId.trim()
            : `book-${i}`,
        title: rawId.title.trim(),
        ...(typeof rawId.subtitle === 'string' && rawId.subtitle.trim()
          ? { subtitle: rawId.subtitle.trim() }
          : {}),
        author:
          typeof rawId.author === 'string' && rawId.author.trim()
            ? rawId.author.trim()
            : 'Unknown Author',
        format,
        fileSize:
          typeof rawId.fileSize === 'number' &&
          Number.isFinite(rawId.fileSize) &&
          rawId.fileSize >= 0
            ? Math.round(rawId.fileSize)
            : 0,
        addedAt:
          toIsoTimestamp(parseIsoTimestamp(rawId.addedAt)) ??
          new Date().toISOString(),
        sha256: rawId.sha256.trim().toLowerCase(),
      },
      progress: {
        status,
        isFavorite: Boolean(rawProg.isFavorite),
        personalNotes:
          typeof rawProg.personalNotes === 'string' ? rawProg.personalNotes : '',
        readingSeconds:
          typeof rawProg.readingSeconds === 'number' &&
          Number.isFinite(rawProg.readingSeconds) &&
          rawProg.readingSeconds >= 0
            ? Math.round(rawProg.readingSeconds)
            : 0,
        percentage: pct,
        location,
        ...(lastOpenedIso ? { lastOpenedAt: lastOpenedIso } : {}),
        ...(completedIso ? { completedAt: completedIso } : {}),
      },
      bookmarks,
      highlights,
      ...(sessions.length > 0 ? { sessions } : {}),
    });
  }

  return {
    app: BACKUP_APP_ID,
    backupVersion: BACKUP_VERSION,
    backupType: BACKUP_TYPE,
    createdAt,
    preferences: sanitizePreferences(parsed.preferences),
    books: validatedBooks,
  };
}

function arePdfRectsEqual(
  a?: PdfHighlightRect[],
  b?: PdfHighlightRect[]
): boolean {
  if (!a || !b || a.length !== b.length) return false;
  const tol = 0.002;
  return a.every(
    (ra, idx) =>
      Math.abs(ra.left - b[idx].left) <= tol &&
      Math.abs(ra.top - b[idx].top) <= tol &&
      Math.abs(ra.width - b[idx].width) <= tol &&
      Math.abs(ra.height - b[idx].height) <= tol
  );
}

/**
 * Checks whether an incoming backup highlight already exists locally by ID or canonical anchor.
 */
export function isDuplicateHighlight(
  existing: Highlight[],
  localBookId: string,
  candidate: BackupHighlightEntry
): boolean {
  return existing.some((hl) => {
    if (hl.bookId !== localBookId) return false;
    if (hl.id === candidate.id) return true;

    const anchor = candidate.anchor;
    if ('cfiRange' in anchor) {
      return Boolean(hl.cfiRange && hl.cfiRange.trim() === anchor.cfiRange.trim());
    }
    if ('pageNumber' in anchor) {
      return (
        hl.pageNumber === anchor.pageNumber &&
        arePdfRectsEqual(hl.pdfRects, anchor.pdfRects)
      );
    }
    return (
      hl.chapterIndex === anchor.chapterIndex &&
      hl.startOffset === anchor.startOffset &&
      hl.endOffset === anchor.endOffset
    );
  });
}

/**
 * Checks whether a hydrated Highlight record duplicates an existing local highlight.
 */
export function isDuplicateHighlightRecord(
  existing: Highlight[],
  localBookId: string,
  candidate: Highlight
): boolean {
  const anchor = serializeHighlightAnchor(candidate);
  if (!anchor) return false;
  return isDuplicateHighlight(existing, localBookId, {
    id: candidate.id,
    color: candidate.color,
    note: candidate.note,
    createdAt: '',
    updatedAt: '',
    locationLabel: candidate.locationLabel,
    percentage: candidate.percentage,
    anchor,
  });
}

function areLocationsEquivalent(
  a: BookLocation,
  b: BookLocation,
  format: BookFormat
): boolean {
  if (format === 'epub') {
    if (a.cfi && b.cfi) return a.cfi.trim() === b.cfi.trim();
    return (a.percentage ?? 0) === (b.percentage ?? 0);
  }
  if (format === 'pdf') {
    return (
      (a.page ?? 1) === (b.page ?? 1) &&
      Math.abs((a.scrollRatio ?? 0) - (b.scrollRatio ?? 0)) < 0.005
    );
  }
  return (
    (a.chapterIndex ?? 0) === (b.chapterIndex ?? 0) &&
    (a.charOffset ?? a.paragraphIndex ?? 0) ===
      (b.charOffset ?? b.paragraphIndex ?? 0)
  );
}

/**
 * Compares a validated backup against locally stored books by SHA-256 content fingerprints
 * computed from actual local file bytes in IndexedDB.
 */
export async function analyzeBackupRestore(params: {
  backup: ImTheReaderBackupV1;
  books: BookRecord[];
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
  currentSettings: AppSettings;
  getFileBuffer: (bookId: string) => Promise<ArrayBuffer | undefined>;
}): Promise<BackupRestoreAnalysis> {
  const {
    backup,
    books,
    bookmarks,
    highlights,
    sessions,
    currentSettings,
    getFileBuffer,
  } = params;

  const bySha256 = new Map<string, BookRecord[]>();
  const backfilledChecksums: Array<{ bookId: string; sha256: string }> = [];

  for (const book of books) {
    const buffer = await getFileBuffer(book.id);
    let sha256: string | undefined;
    if (buffer) {
      sha256 = await computeSha256Hex(buffer);
      if (book.contentSha256 !== sha256) {
        backfilledChecksums.push({ bookId: book.id, sha256 });
      }
    } else if (isValidSha256Hex(book.contentSha256)) {
      sha256 = book.contentSha256.toLowerCase();
    }
    if (!sha256) continue;

    const list = bySha256.get(sha256) ?? [];
    list.push(book);
    bySha256.set(sha256, list);
  }

  const matched: MatchedRestoreBook[] = [];
  const unavailable: UnavailableRestoreBook[] = [];
  const usedLocalIds = new Set<string>();

  for (const entry of backup.books) {
    const candidates = bySha256.get(entry.identity.sha256) ?? [];
    const localBook =
      candidates.find((b) => !usedLocalIds.has(b.id)) ?? candidates[0];

    if (!localBook) {
      const normalizedTitle = entry.identity.title.trim().toLowerCase();
      const sameTitleMismatch = books.some(
        (b) =>
          b.title.trim().toLowerCase() === normalizedTitle &&
          b.format === entry.identity.format
      );
      unavailable.push({
        backupEntry: entry,
        sameTitleMismatch,
      });
      continue;
    }

    usedLocalIds.add(localBook.id);

    const localBookmarks = bookmarks.filter((bm) => bm.bookId === localBook.id);
    const newBookmarks: BackupBookmarkEntry[] = [];
    let duplicateBookmarksCount = 0;

    for (const bm of entry.bookmarks) {
      const dup = findDuplicateBookmark(
        [
          ...localBookmarks,
          ...newBookmarks.map((nb, idx) => ({
            id: `pending-${idx}`,
            bookId: localBook.id,
            title: nb.title,
            location: nb.location,
            createdAt: 0,
          })),
        ],
        { bookId: localBook.id, location: bm.location },
        localBook.format
      );
      if (dup) {
        duplicateBookmarksCount += 1;
      } else {
        newBookmarks.push(bm);
      }
    }

    const newHighlights: BackupHighlightEntry[] = [];
    let duplicateHighlightsCount = 0;

    for (const hl of entry.highlights) {
      const dup =
        isDuplicateHighlight(highlights, localBook.id, hl) ||
        newHighlights.some((nh) => nh.id === hl.id);
      if (dup) {
        duplicateHighlightsCount += 1;
      } else {
        newHighlights.push(hl);
      }
    }

    const localTime = localBook.lastOpenedAt ?? localBook.completedAt;
    const backupTime =
      parseIsoTimestamp(entry.progress.lastOpenedAt) ??
      parseIsoTimestamp(entry.progress.completedAt);

    const localHasProgress =
      Boolean(localBook.lastOpenedAt) ||
      (localBook.progress.percentage ?? 0) > 0 ||
      localBook.status !== 'want_to_read';

    const locationsDiffer = !areLocationsEquivalent(
      localBook.progress,
      entry.progress.location,
      localBook.format
    );

    const hasProgressConflict = Boolean(
      localHasProgress &&
        localTime !== undefined &&
        (backupTime === undefined || localTime > backupTime) &&
        (locationsDiffer ||
          localBook.progress.percentage !== entry.progress.percentage)
    );

    const existingSessions = sessions.filter((s) => s.bookId === localBook.id);
    const sessionsToMerge = (entry.sessions ?? []).filter((incoming) => {
      if (!incoming.isManual) {
        const canonicalId = `ses-${localBook.id}-${incoming.dateKey}`;
        const existing = existingSessions.find((s) => s.id === canonicalId);
        return !existing || incoming.seconds > existing.seconds;
      }
      return !existingSessions.some((s) => s.id === incoming.id);
    });

    matched.push({
      backupEntry: entry,
      localBook,
      verifiedSha256: entry.identity.sha256,
      hasProgressConflict,
      localLastOpenedAt: localTime,
      backupLastOpenedAt: backupTime,
      newBookmarks,
      duplicateBookmarksCount,
      newHighlights,
      duplicateHighlightsCount,
      sessionsToMerge,
    });
  }

  return {
    backup,
    matched,
    unavailable,
    sanitizedPreferences: sanitizePreferences(backup.preferences, currentSettings),
    backfilledChecksums,
  };
}

/**
 * Reconstructs exact highlight quote text strictly from the locally stored matched
 * ebook file so backup JSON files never need to carry extracted book content.
 */
export async function hydrateRestoredHighlights(params: {
  book: BookRecord;
  highlights: BackupHighlightEntry[];
  buffer: ArrayBuffer | undefined;
}): Promise<Highlight[]> {
  const { book, highlights, buffer } = params;
  if (highlights.length === 0) return [];

  let parsedTxt: ParsedTxtBook | null = null;
  let epubBook: {
    ready: Promise<unknown>;
    getRange: (cfi: string) => Promise<Range>;
    destroy: () => void;
  } | null = null;
  let pdfDoc: Awaited<
    ReturnType<Awaited<ReturnType<typeof ensurePdfWorker>>['getDocument']>['promise']
  > | null = null;

  try {
    if (buffer && book.format === 'txt') {
      const text = new TextDecoder('utf-8').decode(buffer);
      parsedTxt = parseTxtBook(text, book.title);
    } else if (buffer && book.format === 'epub') {
      try {
        const { default: ePub } = await import('epubjs');
        const inst = ePub(buffer.slice(0)) as unknown as {
          ready: Promise<unknown>;
          getRange: (cfi: string) => Promise<Range>;
          destroy: () => void;
        };
        await inst.ready;
        epubBook = inst;
      } catch {
        epubBook = null;
      }
    } else if (buffer && book.format === 'pdf') {
      try {
        const pdfjs = await ensurePdfWorker();
        pdfDoc = await pdfjs.getDocument({
          data: new Uint8Array(buffer.slice(0)),
        }).promise;
      } catch {
        pdfDoc = null;
      }
    }

    const hydrated: Highlight[] = [];
    for (const hl of highlights) {
      const createdAt = parseIsoTimestamp(hl.createdAt) ?? Date.now();
      const updatedAt = parseIsoTimestamp(hl.updatedAt) ?? createdAt;
      let quote = `Saved highlight · ${hl.locationLabel}`;

      if ('cfiRange' in hl.anchor) {
        if (epubBook) {
          try {
            const range = await epubBook.getRange(hl.anchor.cfiRange);
            const extracted = range?.toString().replace(/\s+/g, ' ').trim();
            if (extracted) quote = extracted;
          } catch {
            // Keep anchor label fallback
          }
        }
        hydrated.push({
          id: hl.id,
          bookId: book.id,
          quote,
          note: hl.note,
          color: hl.color,
          createdAt,
          updatedAt,
          cfiRange: hl.anchor.cfiRange,
          locationLabel: hl.locationLabel,
          percentage: hl.percentage,
        });
      } else if ('pageNumber' in hl.anchor) {
        if (pdfDoc) {
          try {
            const page = await pdfDoc.getPage(hl.anchor.pageNumber);
            const vp = page.getViewport({ scale: 1 });
            const content = await page.getTextContent();
            const chunks: string[] = [];
            for (const item of content.items) {
              if (!('str' in item) || !item.str.trim()) continue;
              const [vx, vy] = vp.convertToViewportPoint(
                item.transform[4],
                item.transform[5]
              );
              const itemH = Math.max(
                8,
                item.height || Math.abs(item.transform[3]) || 12
              );
              const left = vx / vp.width;
              const right = (vx + (item.width || 0)) / vp.width;
              const bottom = vy / vp.height;
              const top = (vy - itemH) / vp.height;
              const overlaps = hl.anchor.pdfRects.some(
                (r) =>
                  right >= r.left - 0.01 &&
                  left <= r.left + r.width + 0.01 &&
                  bottom >= r.top - 0.015 &&
                  top <= r.top + r.height + 0.015
              );
              if (overlaps) {
                chunks.push(item.str);
              }
            }
            page.cleanup();
            const extracted = chunks.join(' ').replace(/\s+/g, ' ').trim();
            if (extracted) quote = extracted;
          } catch {
            // Keep anchor label fallback
          }
        }
        hydrated.push({
          id: hl.id,
          bookId: book.id,
          quote,
          note: hl.note,
          color: hl.color,
          createdAt,
          updatedAt,
          pageNumber: hl.anchor.pageNumber,
          pdfRects: hl.anchor.pdfRects,
          locationLabel: hl.locationLabel,
          percentage: hl.percentage,
        });
      } else {
        if (parsedTxt) {
          const chap = parsedTxt.chapters[hl.anchor.chapterIndex];
          const extracted = chap?.rawText
            .slice(hl.anchor.startOffset, hl.anchor.endOffset)
            .replace(/\s+/g, ' ')
            .trim();
          if (extracted) quote = extracted;
        }
        hydrated.push({
          id: hl.id,
          bookId: book.id,
          quote,
          note: hl.note,
          color: hl.color,
          createdAt,
          updatedAt,
          chapterIndex: hl.anchor.chapterIndex,
          startOffset: hl.anchor.startOffset,
          endOffset: hl.anchor.endOffset,
          locationLabel: hl.locationLabel,
          percentage: hl.percentage,
        });
      }
    }

    return hydrated;
  } finally {
    try {
      epubBook?.destroy();
    } catch {
      // Ignore
    }
    try {
      await pdfDoc?.destroy();
    } catch {
      // Ignore
    }
  }
}

export function mergePersonalNotesNonDestructively(
  localNotes: string,
  backupNotes: string
): string {
  const localTrim = localNotes.trim();
  const backupTrim = backupNotes.trim();
  if (!backupTrim) return localNotes;
  if (!localTrim) return backupNotes;
  if (localTrim === backupTrim || localTrim.includes(backupTrim)) {
    return localNotes;
  }
  if (backupTrim.includes(localTrim)) {
    return backupNotes;
  }
  return `${localTrim}\n\n---\n${backupTrim}`;
}
