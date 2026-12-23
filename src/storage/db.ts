import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  BookFormat,
  BookRecord,
  Bookmark,
  Highlight,
  ReadingSession,
} from '../types';
import { findDuplicateBookmark } from '../books/bookmarks';
import {
  isDuplicateHighlightRecord,
  mergePersonalNotesNonDestructively,
  parseIsoTimestamp,
  type BackupBookProgress,
} from '../books/backup';

interface BookFileRecord {
  bookId: string;
  buffer: ArrayBuffer;
  mimeType: string;
}

interface ImTheReaderDB extends DBSchema {
  books: {
    key: string;
    value: BookRecord;
    indexes: {
      'by-added': number;
      'by-opened': number;
      'by-status': string;
    };
  };
  bookFiles: {
    key: string;
    value: BookFileRecord;
  };
  bookmarks: {
    key: string;
    value: Bookmark;
    indexes: {
      'by-book': string;
    };
  };
  highlights: {
    key: string;
    value: Highlight;
    indexes: {
      'by-book': string;
      'by-created': number;
    };
  };
  sessions: {
    key: string;
    value: ReadingSession;
    indexes: {
      'by-date': string;
      'by-book': string;
    };
  };
}

const DB_NAME = 'imthereader-library';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<ImTheReaderDB>> | null = null;

export function getDB(): Promise<IDBPDatabase<ImTheReaderDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ImTheReaderDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('books')) {
          const bookStore = db.createObjectStore('books', { keyPath: 'id' });
          bookStore.createIndex('by-added', 'addedAt');
          bookStore.createIndex('by-opened', 'lastOpenedAt');
          bookStore.createIndex('by-status', 'status');
        }
        if (!db.objectStoreNames.contains('bookFiles')) {
          db.createObjectStore('bookFiles', { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains('bookmarks')) {
          const bmStore = db.createObjectStore('bookmarks', { keyPath: 'id' });
          bmStore.createIndex('by-book', 'bookId');
        }
        if (!db.objectStoreNames.contains('highlights')) {
          const hlStore = db.createObjectStore('highlights', { keyPath: 'id' });
          hlStore.createIndex('by-book', 'bookId');
          hlStore.createIndex('by-created', 'createdAt');
        }
        if (!db.objectStoreNames.contains('sessions')) {
          const sesStore = db.createObjectStore('sessions', { keyPath: 'id' });
          sesStore.createIndex('by-date', 'dateKey');
          sesStore.createIndex('by-book', 'bookId');
        }
      },
    });
  }
  return dbPromise;
}

export async function getAllBooks(): Promise<BookRecord[]> {
  const db = await getDB();
  return db.getAll('books');
}

export async function saveBookWithFile(
  book: BookRecord,
  buffer: ArrayBuffer,
  mimeType: string
): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(['books', 'bookFiles'], 'readwrite');
  await Promise.all([
    tx.objectStore('books').put(book),
    tx.objectStore('bookFiles').put({
      bookId: book.id,
      buffer,
      mimeType,
    }),
    tx.done,
  ]);
}

export async function updateBookRecord(book: BookRecord): Promise<void> {
  const db = await getDB();
  await db.put('books', book);
}

export async function getBookFileBuffer(
  bookId: string
): Promise<ArrayBuffer | undefined> {
  const db = await getDB();
  const record = await db.get('bookFiles', bookId);
  return record?.buffer;
}

export async function deleteBookAndAnnotations(bookId: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(
    ['books', 'bookFiles', 'bookmarks', 'highlights', 'sessions'],
    'readwrite'
  );
  await tx.objectStore('books').delete(bookId);
  await tx.objectStore('bookFiles').delete(bookId);

  const bmKeys = await tx
    .objectStore('bookmarks')
    .index('by-book')
    .getAllKeys(bookId);
  for (const key of bmKeys) {
    await tx.objectStore('bookmarks').delete(key);
  }

  const hlKeys = await tx
    .objectStore('highlights')
    .index('by-book')
    .getAllKeys(bookId);
  for (const key of hlKeys) {
    await tx.objectStore('highlights').delete(key);
  }

  const sesKeys = await tx
    .objectStore('sessions')
    .index('by-book')
    .getAllKeys(bookId);
  for (const key of sesKeys) {
    await tx.objectStore('sessions').delete(key);
  }

  await tx.done;
}

export async function getAllBookmarks(): Promise<Bookmark[]> {
  const db = await getDB();
  return db.getAll('bookmarks');
}

/**
 * Atomically checks for an existing bookmark at the same canonical position
 * within the same readwrite transaction before inserting.
 */
export async function saveBookmarkIfUnique(
  bookmark: Bookmark,
  format?: BookFormat
): Promise<{ status: 'added' | 'duplicate'; bookmark: Bookmark }> {
  const db = await getDB();
  const tx = db.transaction('bookmarks', 'readwrite');
  const store = tx.objectStore('bookmarks');
  const existing = await store.index('by-book').getAll(bookmark.bookId);
  const duplicate = findDuplicateBookmark(existing, bookmark, format);
  if (duplicate) {
    await tx.done;
    return { status: 'duplicate', bookmark: duplicate };
  }
  await store.put(bookmark);
  await tx.done;
  return { status: 'added', bookmark };
}

export async function deleteBookmark(id: string): Promise<void> {
  const db = await getDB();
  await db.delete('bookmarks', id);
}

export async function getAllHighlights(): Promise<Highlight[]> {
  const db = await getDB();
  return db.getAll('highlights');
}

export async function saveHighlight(highlight: Highlight): Promise<void> {
  const db = await getDB();
  await db.put('highlights', highlight);
}

export async function deleteHighlight(id: string): Promise<void> {
  const db = await getDB();
  await db.delete('highlights', id);
}

export async function getAllSessions(): Promise<ReadingSession[]> {
  const db = await getDB();
  return db.getAll('sessions');
}

export async function saveSession(session: ReadingSession): Promise<void> {
  const db = await getDB();
  await db.put('sessions', session);
}

export interface PreparedRestoreBook {
  localBookId: string;
  verifiedSha256: string;
  description?: string;
  applyProgress: boolean;
  progress: BackupBookProgress;
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
}

export interface AppliedRestoreCounts {
  restoredBooksCount: number;
  restoredBookmarksCount: number;
  restoredHighlightsCount: number;
  restoredNotesCount: number;
  restoredSessionsCount: number;
}

export async function backfillBookChecksums(
  entries: Array<{ bookId: string; sha256: string }>
): Promise<void> {
  if (entries.length === 0) return;
  const db = await getDB();
  const tx = db.transaction('books', 'readwrite');
  const store = tx.objectStore('books');
  for (const { bookId, sha256 } of entries) {
    const book = await store.get(bookId);
    if (book && book.contentSha256 !== sha256) {
      await store.put({ ...book, contentSha256: sha256 });
    }
  }
  await tx.done;
}

export async function applyBackupRestoreToDb(
  preparedBooks: PreparedRestoreBook[]
): Promise<AppliedRestoreCounts> {
  if (preparedBooks.length === 0) {
    return {
      restoredBooksCount: 0,
      restoredBookmarksCount: 0,
      restoredHighlightsCount: 0,
      restoredNotesCount: 0,
      restoredSessionsCount: 0,
    };
  }

  const db = await getDB();
  const tx = db.transaction(
    ['books', 'bookmarks', 'highlights', 'sessions'],
    'readwrite'
  );
  const booksStore = tx.objectStore('books');
  const bookmarksStore = tx.objectStore('bookmarks');
  const highlightsStore = tx.objectStore('highlights');
  const sessionsStore = tx.objectStore('sessions');

  const [allBookmarks, allHighlights, allSessions] = await Promise.all([
    bookmarksStore.getAll(),
    highlightsStore.getAll(),
    sessionsStore.getAll(),
  ]);

  const existingBookmarkIds = new Set(allBookmarks.map((b) => b.id));
  const existingHighlightIds = new Set(allHighlights.map((h) => h.id));
  const existingSessionMap = new Map(allSessions.map((s) => [s.id, s]));

  let restoredBooksCount = 0;
  let restoredBookmarksCount = 0;
  let restoredHighlightsCount = 0;
  let restoredNotesCount = 0;
  let restoredSessionsCount = 0;

  for (const item of preparedBooks) {
    const localBook = await booksStore.get(item.localBookId);
    if (!localBook) continue;

    for (const bm of item.bookmarks) {
      const candidate: Bookmark = {
        ...bm,
        bookId: localBook.id,
      };
      if (findDuplicateBookmark(allBookmarks, candidate)) {
        continue;
      }
      if (existingBookmarkIds.has(candidate.id)) {
        candidate.id = `bm-${crypto.randomUUID()}`;
      }
      await bookmarksStore.put(candidate);
      allBookmarks.push(candidate);
      existingBookmarkIds.add(candidate.id);
      restoredBookmarksCount += 1;
    }

    for (const hl of item.highlights) {
      const candidate: Highlight = {
        ...hl,
        bookId: localBook.id,
      };
      if (isDuplicateHighlightRecord(allHighlights, localBook.id, candidate)) {
        continue;
      }
      if (existingHighlightIds.has(candidate.id)) {
        candidate.id = `hl-${crypto.randomUUID()}`;
      }
      await highlightsStore.put(candidate);
      allHighlights.push(candidate);
      existingHighlightIds.add(candidate.id);
      restoredHighlightsCount += 1;
    }

    let addedSessionSeconds = 0;
    for (const ses of item.sessions) {
      if (!ses.isManual) {
        const canonicalId = `ses-${localBook.id}-${ses.dateKey}`;
        const existing = existingSessionMap.get(canonicalId);
        if (!existing) {
          const nextSession: ReadingSession = {
            ...ses,
            id: canonicalId,
            bookId: localBook.id,
          };
          await sessionsStore.put(nextSession);
          existingSessionMap.set(canonicalId, nextSession);
          addedSessionSeconds += ses.seconds;
          restoredSessionsCount += 1;
        } else if (ses.seconds > existing.seconds) {
          addedSessionSeconds += ses.seconds - existing.seconds;
          const nextSession: ReadingSession = {
            ...existing,
            seconds: ses.seconds,
            startedAt: Math.min(existing.startedAt, ses.startedAt),
            endedAt: Math.max(existing.endedAt, ses.endedAt),
          };
          await sessionsStore.put(nextSession);
          existingSessionMap.set(canonicalId, nextSession);
          restoredSessionsCount += 1;
        }
      } else {
        const alreadyPresent = Array.from(existingSessionMap.values()).some(
          (s) =>
            s.bookId === localBook.id &&
            Boolean(s.isManual) &&
            (s.id === ses.id ||
              (s.dateKey === ses.dateKey &&
                s.seconds === ses.seconds &&
                s.startedAt === ses.startedAt))
        );
        if (alreadyPresent) continue;

        const safeId = existingSessionMap.has(ses.id)
          ? `ses-${crypto.randomUUID()}`
          : ses.id;
        const nextSession: ReadingSession = {
          ...ses,
          id: safeId,
          bookId: localBook.id,
        };
        await sessionsStore.put(nextSession);
        existingSessionMap.set(safeId, nextSession);
        addedSessionSeconds += ses.seconds;
        restoredSessionsCount += 1;
      }
    }

    const nextLastOpened = item.applyProgress
      ? parseIsoTimestamp(item.progress.lastOpenedAt) ?? localBook.lastOpenedAt
      : localBook.lastOpenedAt;
    const nextCompletedAt = item.applyProgress
      ? item.progress.status === 'completed'
        ? parseIsoTimestamp(item.progress.completedAt) ??
          localBook.completedAt ??
          Date.now()
        : parseIsoTimestamp(item.progress.completedAt)
      : localBook.completedAt;

    const mergedPersonalNotes = mergePersonalNotesNonDestructively(
      localBook.personalNotes ?? '',
      item.progress.personalNotes ?? ''
    );
    if (mergedPersonalNotes.trim() !== (localBook.personalNotes ?? '').trim()) {
      restoredNotesCount += 1;
    }

    const updatedBook: BookRecord = {
      ...localBook,
      ...(item.verifiedSha256 ? { contentSha256: item.verifiedSha256 } : {}),
      ...(!localBook.description && item.description
        ? { description: item.description }
        : {}),
      isFavorite: localBook.isFavorite || item.progress.isFavorite,
      personalNotes: mergedPersonalNotes,
      readingSeconds: Math.max(
        (localBook.readingSeconds ?? 0) + addedSessionSeconds,
        item.progress.readingSeconds ?? 0
      ),
      ...(item.applyProgress
        ? {
            status: item.progress.status,
            progress: {
              ...item.progress.location,
              percentage: item.progress.percentage,
            },
            lastOpenedAt: nextLastOpened,
            completedAt: nextCompletedAt,
          }
        : {}),
    };

    await booksStore.put(updatedBook);
    restoredBooksCount += 1;
  }

  await tx.done;

  return {
    restoredBooksCount,
    restoredBookmarksCount,
    restoredHighlightsCount,
    restoredNotesCount,
    restoredSessionsCount,
  };
}

export async function clearAllLibraryData(): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(
    ['books', 'bookFiles', 'bookmarks', 'highlights', 'sessions'],
    'readwrite'
  );
  await Promise.all([
    tx.objectStore('books').clear(),
    tx.objectStore('bookFiles').clear(),
    tx.objectStore('bookmarks').clear(),
    tx.objectStore('highlights').clear(),
    tx.objectStore('sessions').clear(),
    tx.done,
  ]);
}
