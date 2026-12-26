import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  BookFormat,
  BookRecord,
  Bookmark,
  Highlight,
  ReadingSession,
} from '../types';
import type {
  PairedDeviceRecord,
  SyncAppliedOpRecord,
  SyncConflictRecord,
  SyncEntityHlcIndex,
  SyncEntityType,
  SyncOperationPayload,
  SyncOutboxItem,
  SyncPendingBookRecord,
  SyncStateRecord,
  SyncTombstoneRecord,
} from '../types/sync';
import { createHlcGenerator } from '../sync/hlc';
import { assertNoForbiddenSyncData, buildTombstoneKey } from '../sync/merge';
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
  syncState: {
    key: 'local';
    value: SyncStateRecord;
  };
  syncDevices: {
    key: string;
    value: PairedDeviceRecord;
  };
  syncOutbox: {
    key: string;
    value: SyncOutboxItem;
    indexes: {
      'by-status': string;
      'by-seq': number;
    };
  };
  syncAppliedOps: {
    key: string;
    value: SyncAppliedOpRecord;
    indexes: {
      'by-applied': number;
    };
  };
  syncPendingBooks: {
    key: string;
    value: SyncPendingBookRecord;
  };
  syncTombstones: {
    key: string;
    value: SyncTombstoneRecord;
    indexes: {
      'by-deleted': number;
    };
  };
  syncConflicts: {
    key: string;
    value: SyncConflictRecord;
    indexes: {
      'by-entity': string;
    };
  };
}

export const DB_NAME = 'imthereader-library';
export const DB_VERSION = 2;

export function applyImTheReaderSchemaUpgrade(
  db: IDBPDatabase<ImTheReaderDB>,
  oldVersion: number
): void {
  if (oldVersion < 1) {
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
  }

  // Additive v2 migration: strictly creates new sync stores without touching
  // any existing book, file, bookmark, highlight, or session records.
  if (oldVersion < 2) {
    if (!db.objectStoreNames.contains('syncState')) {
      db.createObjectStore('syncState', { keyPath: 'key' });
    }
    if (!db.objectStoreNames.contains('syncDevices')) {
      db.createObjectStore('syncDevices', { keyPath: 'deviceId' });
    }
    if (!db.objectStoreNames.contains('syncOutbox')) {
      const outbox = db.createObjectStore('syncOutbox', { keyPath: 'opId' });
      outbox.createIndex('by-status', 'status');
      outbox.createIndex('by-seq', 'deviceSeq');
    }
    if (!db.objectStoreNames.contains('syncAppliedOps')) {
      const applied = db.createObjectStore('syncAppliedOps', { keyPath: 'opId' });
      applied.createIndex('by-applied', 'appliedAt');
    }
    if (!db.objectStoreNames.contains('syncPendingBooks')) {
      db.createObjectStore('syncPendingBooks', { keyPath: 'sha256' });
    }
    if (!db.objectStoreNames.contains('syncTombstones')) {
      const tombstones = db.createObjectStore('syncTombstones', { keyPath: 'key' });
      tombstones.createIndex('by-deleted', 'deletedAt');
    }
    if (!db.objectStoreNames.contains('syncConflicts')) {
      const conflicts = db.createObjectStore('syncConflicts', {
        keyPath: 'conflictId',
      });
      conflicts.createIndex('by-entity', 'entityKey');
    }
  }
}

let dbPromise: Promise<IDBPDatabase<ImTheReaderDB>> | null = null;

export function getDB(): Promise<IDBPDatabase<ImTheReaderDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ImTheReaderDB>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        applyImTheReaderSchemaUpgrade(db, oldVersion);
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

// --- Phase 2A Local Sync Store Primitives (strictly local, zero network) ---

export async function getSyncState(): Promise<SyncStateRecord | undefined> {
  const db = await getDB();
  return db.get('syncState', 'local');
}

export async function saveSyncState(state: SyncStateRecord): Promise<void> {
  const db = await getDB();
  await db.put('syncState', state);
}

export async function getAllPairedDevices(): Promise<PairedDeviceRecord[]> {
  const db = await getDB();
  return db.getAll('syncDevices');
}

export async function putPairedDevice(device: PairedDeviceRecord): Promise<void> {
  const db = await getDB();
  await db.put('syncDevices', device);
}

export async function enqueueSyncOutboxItem(item: SyncOutboxItem): Promise<void> {
  const db = await getDB();
  await db.put('syncOutbox', item);
}

export async function getPendingSyncOutboxItems(): Promise<SyncOutboxItem[]> {
  const db = await getDB();
  const pending = await db.getAllFromIndex('syncOutbox', 'by-status', 'pending');
  return pending.sort((a, b) => a.deviceSeq - b.deviceSeq);
}

export async function markSyncOutboxStatus(
  opId: string,
  status: SyncOutboxItem['status'],
  lastError?: string
): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('syncOutbox', 'readwrite');
  const existing = await tx.store.get(opId);
  if (existing) {
    await tx.store.put({
      ...existing,
      status,
      ...(lastError !== undefined ? { lastError } : {}),
    });
  }
  await tx.done;
}

export async function hasAppliedSyncOp(opId: string): Promise<boolean> {
  const db = await getDB();
  const entry = await db.get('syncAppliedOps', opId);
  return Boolean(entry);
}

export async function getAppliedSyncOp(
  opId: string
): Promise<SyncAppliedOpRecord | undefined> {
  const db = await getDB();
  return db.get('syncAppliedOps', opId);
}

export async function pruneAppliedSyncOpsBefore(
  cutoffMs: number,
  limit = 200
): Promise<number> {
  const db = await getDB();
  const tx = db.transaction('syncAppliedOps', 'readwrite');
  const index = tx.store.index('by-applied');
  const range = IDBKeyRange.upperBound(cutoffMs);
  let cursor = await index.openCursor(range);
  let deleted = 0;
  while (cursor && deleted < limit) {
    await cursor.delete();
    deleted += 1;
    cursor = await cursor.continue();
  }
  await tx.done;
  return deleted;
}

export async function recordAppliedSyncOp(
  record: SyncAppliedOpRecord
): Promise<void> {
  const db = await getDB();
  await db.put('syncAppliedOps', record);
}

export async function getSyncTombstone(
  key: string
): Promise<SyncTombstoneRecord | undefined> {
  const db = await getDB();
  return db.get('syncTombstones', key);
}

export async function putSyncTombstone(
  tombstone: SyncTombstoneRecord
): Promise<void> {
  const db = await getDB();
  await db.put('syncTombstones', tombstone);
}

export async function getSyncPendingBook(
  sha256: string
): Promise<SyncPendingBookRecord | undefined> {
  const db = await getDB();
  return db.get('syncPendingBooks', sha256.toLowerCase());
}

export async function getAllSyncPendingBooks(): Promise<SyncPendingBookRecord[]> {
  const db = await getDB();
  return db.getAll('syncPendingBooks');
}

export async function putSyncPendingBook(
  record: SyncPendingBookRecord
): Promise<void> {
  const db = await getDB();
  await db.put('syncPendingBooks', {
    ...record,
    sha256: record.sha256.toLowerCase(),
  });
}

export async function deleteSyncPendingBook(sha256: string): Promise<void> {
  const db = await getDB();
  await db.delete('syncPendingBooks', sha256.toLowerCase());
}

export async function getAllSyncConflicts(): Promise<SyncConflictRecord[]> {
  const db = await getDB();
  return db.getAll('syncConflicts');
}

export async function putSyncConflict(
  conflict: SyncConflictRecord
): Promise<void> {
  const db = await getDB();
  await db.put('syncConflicts', conflict);
}

export async function clearSyncDataOnly(): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(
    [
      'syncState',
      'syncDevices',
      'syncOutbox',
      'syncAppliedOps',
      'syncPendingBooks',
      'syncTombstones',
      'syncConflicts',
    ],
    'readwrite'
  );
  await Promise.all([
    tx.objectStore('syncState').clear(),
    tx.objectStore('syncDevices').clear(),
    tx.objectStore('syncOutbox').clear(),
    tx.objectStore('syncAppliedOps').clear(),
    tx.objectStore('syncPendingBooks').clear(),
    tx.objectStore('syncTombstones').clear(),
    tx.objectStore('syncConflicts').clear(),
    tx.done,
  ]);
}

// --- Phase 2C Atomic Domain + Sync Outbox Transactions ---

export function emptyEntityHlcs(): SyncEntityHlcIndex {
  return {
    bookMeta: {},
    bookProgress: {},
    bookNotes: {},
    highlights: {},
    styles: {},
    prefs: {},
  };
}

export function normalizeEntityHlcs(
  raw?: Partial<SyncEntityHlcIndex>
): SyncEntityHlcIndex {
  return {
    bookMeta: { ...(raw?.bookMeta ?? {}) },
    bookProgress: { ...(raw?.bookProgress ?? {}) },
    bookNotes: { ...(raw?.bookNotes ?? {}) },
    highlights: { ...(raw?.highlights ?? {}) },
    styles: { ...(raw?.styles ?? {}) },
    prefs: { ...(raw?.prefs ?? {}) },
  };
}

export interface LocalSyncOpDescriptor {
  entityType: SyncEntityType;
  entityId: string;
  bookSha256?: string;
  action: 'upsert' | 'delete';
  data?: Record<string, unknown>;
  coalesceProgress?: boolean;
  includeBaseHlc?: 'book_notes' | 'highlight_note';
  recordTombstone?: boolean;
}

type OutboxTxStores = ['syncState', 'syncOutbox', 'syncTombstones'];

async function enqueueLocalOpsInTx(
  stateStore: {
    get: (key: 'local') => Promise<SyncStateRecord | undefined>;
    put: (value: SyncStateRecord) => Promise<unknown>;
  },
  outboxStore: {
    put: (value: SyncOutboxItem) => Promise<unknown>;
    index: (name: 'by-status') => {
      getAll: (query: string) => Promise<SyncOutboxItem[]>;
    };
    delete: (key: string) => Promise<unknown>;
  },
  tombstoneStore: {
    put: (value: SyncTombstoneRecord) => Promise<unknown>;
  },
  ops: LocalSyncOpDescriptor[],
  now = Date.now()
): Promise<boolean> {
  if (ops.length === 0) return false;
  const state = await stateStore.get('local');
  if (!state || !state.enabled || !state.groupId || !state.syncKey) {
    return false;
  }

  const hlcGen = createHlcGenerator(state.deviceId, state.lastHlc);
  let nextSeq = state.nextSeq;
  const entityHlcs = normalizeEntityHlcs(state.entityHlcs);
  let enqueuedAny = false;

  for (const op of ops) {
    if (op.data) {
      assertNoForbiddenSyncData(op.data, `${op.entityType}:${op.entityId}`);
    }

    let baseHlc: string | undefined;
    if (op.includeBaseHlc === 'book_notes' && op.bookSha256) {
      baseHlc = entityHlcs.bookNotes[op.bookSha256];
    } else if (op.includeBaseHlc === 'highlight_note') {
      baseHlc = entityHlcs.highlights[op.entityId];
    }

    const hlc = hlcGen.tick(now);
    const opId = `op-${crypto.randomUUID()}`;
    const deviceSeq = nextSeq++;

    if (op.coalesceProgress && op.entityType === 'book_progress' && op.bookSha256) {
      const pending = await outboxStore.index('by-status').getAll('pending');
      for (const old of pending) {
        if (
          old.entityType === 'book_progress' &&
          old.bookSha256 === op.bookSha256
        ) {
          await outboxStore.delete(old.opId);
        }
      }
    }

    const payload: SyncOperationPayload = {
      opId,
      senderDeviceId: state.deviceId,
      deviceSeq,
      hlc,
      ...(baseHlc ? { baseHlc } : {}),
      entityType: op.entityType,
      entityId: op.entityId,
      ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
      action: op.action,
      ...(op.data !== undefined ? { data: op.data } : {}),
    };

    const item: SyncOutboxItem = {
      opId,
      deviceSeq,
      entityType: op.entityType,
      entityId: op.entityId,
      ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
      action: op.action,
      hlc,
      ...(baseHlc ? { baseHlc } : {}),
      payload,
      createdAt: now,
      attempts: 0,
      nextRetryAt: now,
      status: 'pending',
    };
    await outboxStore.put(item);

    if (op.action === 'upsert') {
      if (op.entityType === 'book_meta' && op.bookSha256) {
        entityHlcs.bookMeta[op.bookSha256.toLowerCase()] = hlc;
      } else if (op.entityType === 'book_progress' && op.bookSha256) {
        entityHlcs.bookProgress[op.bookSha256.toLowerCase()] = hlc;
      } else if (op.entityType === 'book_notes' && op.bookSha256) {
        entityHlcs.bookNotes[op.bookSha256.toLowerCase()] = hlc;
      } else if (op.entityType === 'highlight') {
        entityHlcs.highlights[op.entityId] = hlc;
      } else if (op.entityType === 'highlight_style') {
        entityHlcs.styles[op.entityId] = hlc;
      } else if (op.entityType === 'preference') {
        entityHlcs.prefs[op.entityId] = hlc;
      }
    }

    if (op.action === 'delete' && op.recordTombstone !== false) {
      const tombstone: SyncTombstoneRecord = {
        key: buildTombstoneKey(op.entityType, op.entityId),
        entityType: op.entityType,
        entityId: op.entityId,
        ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
        deletedHlc: hlc,
        deletedAt: now,
        deletedByDeviceId: state.deviceId,
      };
      await tombstoneStore.put(tombstone);
      if (op.entityType === 'highlight') {
        delete entityHlcs.highlights[op.entityId];
      } else if (op.entityType === 'highlight_style') {
        entityHlcs.styles[op.entityId] = hlc;
      }
    }

    enqueuedAny = true;
  }

  if (enqueuedAny) {
    await stateStore.put({
      ...state,
      nextSeq,
      lastHlc: hlcGen.current(),
      entityHlcs,
    });
  }

  return enqueuedAny;
}

export async function enqueueLocalSyncOps(
  ops: LocalSyncOpDescriptor[],
  now = Date.now()
): Promise<boolean> {
  if (ops.length === 0) return false;
  const db = await getDB();
  const tx = db.transaction(['syncState', 'syncOutbox', 'syncTombstones'] as OutboxTxStores, 'readwrite');
  const enqueued = await enqueueLocalOpsInTx(
    tx.objectStore('syncState'),
    tx.objectStore('syncOutbox'),
    tx.objectStore('syncTombstones'),
    ops,
    now
  );
  await tx.done;
  return enqueued;
}

export async function updateBookRecordWithSync(
  book: BookRecord,
  syncOps: LocalSyncOpDescriptor[]
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    ['books', 'syncState', 'syncOutbox', 'syncTombstones'],
    'readwrite'
  );
  await tx.objectStore('books').put(book);
  const enqueued = await enqueueLocalOpsInTx(
    tx.objectStore('syncState'),
    tx.objectStore('syncOutbox'),
    tx.objectStore('syncTombstones'),
    syncOps
  );
  await tx.done;
  return enqueued;
}

export async function saveBookmarkIfUniqueWithSync(
  bookmark: Bookmark,
  format: BookFormat | undefined,
  buildOp: (saved: Bookmark) => LocalSyncOpDescriptor | null
): Promise<{ status: 'added' | 'duplicate'; bookmark: Bookmark; enqueued: boolean }> {
  const db = await getDB();
  const tx = db.transaction(
    ['bookmarks', 'syncState', 'syncOutbox', 'syncTombstones'],
    'readwrite'
  );
  const store = tx.objectStore('bookmarks');
  const existing = await store.index('by-book').getAll(bookmark.bookId);
  const duplicate = findDuplicateBookmark(existing, bookmark, format);
  if (duplicate) {
    await tx.done;
    return { status: 'duplicate', bookmark: duplicate, enqueued: false };
  }
  await store.put(bookmark);
  const op = buildOp(bookmark);
  const enqueued = op
    ? await enqueueLocalOpsInTx(
        tx.objectStore('syncState'),
        tx.objectStore('syncOutbox'),
        tx.objectStore('syncTombstones'),
        [op]
      )
    : false;
  await tx.done;
  return { status: 'added', bookmark, enqueued };
}

export async function deleteBookmarkWithSync(
  id: string,
  op: LocalSyncOpDescriptor | null
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    ['bookmarks', 'syncState', 'syncOutbox', 'syncTombstones'],
    'readwrite'
  );
  await tx.objectStore('bookmarks').delete(id);
  const enqueued = op
    ? await enqueueLocalOpsInTx(
        tx.objectStore('syncState'),
        tx.objectStore('syncOutbox'),
        tx.objectStore('syncTombstones'),
        [op]
      )
    : false;
  await tx.done;
  return enqueued;
}

export async function saveHighlightWithSync(
  highlight: Highlight,
  op: LocalSyncOpDescriptor | null
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    ['highlights', 'syncState', 'syncOutbox', 'syncTombstones'],
    'readwrite'
  );
  await tx.objectStore('highlights').put(highlight);
  const enqueued = op
    ? await enqueueLocalOpsInTx(
        tx.objectStore('syncState'),
        tx.objectStore('syncOutbox'),
        tx.objectStore('syncTombstones'),
        [op]
      )
    : false;
  await tx.done;
  return enqueued;
}

export async function deleteHighlightWithSync(
  id: string,
  op: LocalSyncOpDescriptor | null
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    ['highlights', 'syncState', 'syncOutbox', 'syncTombstones'],
    'readwrite'
  );
  await tx.objectStore('highlights').delete(id);
  const enqueued = op
    ? await enqueueLocalOpsInTx(
        tx.objectStore('syncState'),
        tx.objectStore('syncOutbox'),
        tx.objectStore('syncTombstones'),
        [op]
      )
    : false;
  await tx.done;
  return enqueued;
}

export async function saveSessionAndBookWithSync(
  session: ReadingSession,
  book: BookRecord | null,
  ops: LocalSyncOpDescriptor[]
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    ['sessions', 'books', 'syncState', 'syncOutbox', 'syncTombstones'],
    'readwrite'
  );
  await tx.objectStore('sessions').put(session);
  if (book) {
    await tx.objectStore('books').put(book);
  }
  const enqueued = await enqueueLocalOpsInTx(
    tx.objectStore('syncState'),
    tx.objectStore('syncOutbox'),
    tx.objectStore('syncTombstones'),
    ops
  );
  await tx.done;
  return enqueued;
}

export async function deleteBookAndAnnotationsWithSync(
  bookId: string,
  op: LocalSyncOpDescriptor | null
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    [
      'books',
      'bookFiles',
      'bookmarks',
      'highlights',
      'sessions',
      'syncState',
      'syncOutbox',
      'syncTombstones',
    ],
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

  const enqueued = op
    ? await enqueueLocalOpsInTx(
        tx.objectStore('syncState'),
        tx.objectStore('syncOutbox'),
        tx.objectStore('syncTombstones'),
        [op]
      )
    : false;

  await tx.done;
  return enqueued;
}

/**
 * Atomically saves a newly imported local ebook file and attaches any waiting
 * `syncPendingBooks` metadata/annotations matched strictly by `contentSha256` + `format`.
 */
export async function saveBookWithFileAndAttachPending(
  book: BookRecord,
  buffer: ArrayBuffer,
  mimeType: string
): Promise<{
  book: BookRecord;
  attachedPending: boolean;
  attachedBookmarks: number;
  attachedHighlights: number;
  attachedSessions: number;
}> {
  const db = await getDB();
  const tx = db.transaction(
    [
      'books',
      'bookFiles',
      'bookmarks',
      'highlights',
      'sessions',
      'syncPendingBooks',
      'syncTombstones',
      'syncState',
    ],
    'readwrite'
  );

  const sha = book.contentSha256?.toLowerCase();
  const pendingStore = tx.objectStore('syncPendingBooks');
  const pending = sha ? await pendingStore.get(sha) : undefined;

  let finalBook = book;
  let attachedPending = false;
  let attachedBookmarks = 0;
  let attachedHighlights = 0;
  let attachedSessions = 0;

  if (pending && pending.format === book.format) {
    const tombstoneStore = tx.objectStore('syncTombstones');
    const bmStore = tx.objectStore('bookmarks');
    const hlStore = tx.objectStore('highlights');
    const sesStore = tx.objectStore('sessions');

    const attachedSessionSeconds = pending.sessions.reduce(
      (sum, s) => sum + (Number.isFinite(s.seconds) ? s.seconds : 0),
      0
    );

    finalBook = {
      ...book,
      title: pending.title || book.title,
      subtitle: pending.subtitle ?? book.subtitle,
      author: pending.author || book.author,
      description: book.description || pending.description || '',
      categories:
        pending.categories && pending.categories.length > 0
          ? pending.categories
          : book.categories,
      language: pending.language ?? book.language,
      publisher: pending.publisher ?? book.publisher,
      pageCount: pending.pageCount ?? book.pageCount,
      chapterCount: pending.chapterCount ?? book.chapterCount,
      estimatedMinutes: pending.estimatedMinutes ?? book.estimatedMinutes,
      status: pending.status,
      isFavorite: pending.isFavorite,
      personalNotes: pending.personalNotes ?? '',
      lastOpenedAt: pending.lastOpenedAt,
      completedAt: pending.completedAt,
      progress: pending.progress ?? book.progress,
      readingSeconds: Math.max(pending.readingSeconds ?? 0, attachedSessionSeconds),
      // Strictly keep local file identity, cover artwork, and caches
      id: book.id,
      contentSha256: book.contentSha256,
      fileSize: book.fileSize,
      coverDataUrl: book.coverDataUrl,
    };

    for (const bm of pending.bookmarks) {
      const tomb = await tombstoneStore.get(buildTombstoneKey('bookmark', bm.id));
      if (tomb) continue;
      await bmStore.put({ ...bm, bookId: finalBook.id });
      attachedBookmarks += 1;
    }

    for (const hl of pending.highlights) {
      const tomb = await tombstoneStore.get(buildTombstoneKey('highlight', hl.id));
      if (tomb) continue;
      await hlStore.put({ ...hl, bookId: finalBook.id });
      attachedHighlights += 1;
    }

    for (const ses of pending.sessions) {
      const tomb = await tombstoneStore.get(buildTombstoneKey('session', ses.id));
      if (tomb) continue;
      await sesStore.put({ ...ses, bookId: finalBook.id });
      attachedSessions += 1;
    }

    const stateStore = tx.objectStore('syncState');
    const state = await stateStore.get('local');
    if (state && sha) {
      const entityHlcs = normalizeEntityHlcs(state.entityHlcs);
      if (pending.metaHlc) entityHlcs.bookMeta[sha] = pending.metaHlc;
      if (pending.progressHlc) entityHlcs.bookProgress[sha] = pending.progressHlc;
      if (pending.notesHlc) entityHlcs.bookNotes[sha] = pending.notesHlc;
      await stateStore.put({ ...state, entityHlcs });
    }

    if (sha) {
      await pendingStore.delete(sha);
    }
    attachedPending = true;
  }

  await tx.objectStore('books').put(finalBook);
  await tx.objectStore('bookFiles').put({
    bookId: finalBook.id,
    buffer,
    mimeType,
  });
  await tx.done;

  return {
    book: finalBook,
    attachedPending,
    attachedBookmarks,
    attachedHighlights,
    attachedSessions,
  };
}

export interface RemoteSyncBatchSnapshot {
  state: SyncStateRecord;
  books: BookRecord[];
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
  devices: PairedDeviceRecord[];
  pendingBooks: SyncPendingBookRecord[];
  tombstones: SyncTombstoneRecord[];
  conflicts: SyncConflictRecord[];
  appliedOpIds: Set<string>;
}

/**
 * Runs a remote pull-apply batch inside ONE atomic IndexedDB readwrite transaction.
 * Guarantees that remote state + appliedOpIds commit together BEFORE the relay ACK is sent.
 */
export async function runAtomicRemoteSyncTransaction<T>(
  opIdsToCheck: string[],
  mutator: (
    snapshot: RemoteSyncBatchSnapshot,
    writes: {
      putState: (state: SyncStateRecord) => Promise<void>;
      putBook: (book: BookRecord) => Promise<void>;
      putBookmark: (bm: Bookmark) => Promise<void>;
      deleteBookmark: (id: string) => Promise<void>;
      putHighlight: (hl: Highlight) => Promise<void>;
      deleteHighlight: (id: string) => Promise<void>;
      putSession: (ses: ReadingSession) => Promise<void>;
      deleteSession: (id: string) => Promise<void>;
      putDevice: (dev: PairedDeviceRecord) => Promise<void>;
      putPendingBook: (pb: SyncPendingBookRecord) => Promise<void>;
      deletePendingBook: (sha256: string) => Promise<void>;
      putTombstone: (tb: SyncTombstoneRecord) => Promise<void>;
      putConflict: (c: SyncConflictRecord) => Promise<void>;
      putAppliedOp: (op: SyncAppliedOpRecord) => Promise<void>;
    }
  ) => Promise<T>
): Promise<T> {
  const db = await getDB();
  const tx = db.transaction(
    [
      'books',
      'bookmarks',
      'highlights',
      'sessions',
      'syncState',
      'syncDevices',
      'syncAppliedOps',
      'syncPendingBooks',
      'syncTombstones',
      'syncConflicts',
    ],
    'readwrite'
  );

  const state = await tx.objectStore('syncState').get('local');
  if (!state) {
    throw new Error('Sync state is not initialized.');
  }

  const [books, bookmarks, highlights, sessions, devices, pendingBooks, tombstones, conflicts] =
    await Promise.all([
      tx.objectStore('books').getAll(),
      tx.objectStore('bookmarks').getAll(),
      tx.objectStore('highlights').getAll(),
      tx.objectStore('sessions').getAll(),
      tx.objectStore('syncDevices').getAll(),
      tx.objectStore('syncPendingBooks').getAll(),
      tx.objectStore('syncTombstones').getAll(),
      tx.objectStore('syncConflicts').getAll(),
    ]);

  const appliedOpIds = new Set<string>();
  const appliedStore = tx.objectStore('syncAppliedOps');
  for (const opId of opIdsToCheck) {
    const existing = await appliedStore.get(opId);
    if (existing) appliedOpIds.add(opId);
  }

  const result = await mutator(
    {
      state,
      books,
      bookmarks,
      highlights,
      sessions,
      devices,
      pendingBooks,
      tombstones,
      conflicts,
      appliedOpIds,
    },
    {
      putState: async (s) => {
        await tx.objectStore('syncState').put(s);
      },
      putBook: async (b) => {
        await tx.objectStore('books').put(b);
      },
      putBookmark: async (bm) => {
        await tx.objectStore('bookmarks').put(bm);
      },
      deleteBookmark: async (id) => {
        await tx.objectStore('bookmarks').delete(id);
      },
      putHighlight: async (hl) => {
        await tx.objectStore('highlights').put(hl);
      },
      deleteHighlight: async (id) => {
        await tx.objectStore('highlights').delete(id);
      },
      putSession: async (ses) => {
        await tx.objectStore('sessions').put(ses);
      },
      deleteSession: async (id) => {
        await tx.objectStore('sessions').delete(id);
      },
      putDevice: async (dev) => {
        await tx.objectStore('syncDevices').put(dev);
      },
      putPendingBook: async (pb) => {
        await tx.objectStore('syncPendingBooks').put({
          ...pb,
          sha256: pb.sha256.toLowerCase(),
        });
      },
      deletePendingBook: async (sha256) => {
        await tx.objectStore('syncPendingBooks').delete(sha256.toLowerCase());
      },
      putTombstone: async (tb) => {
        await tx.objectStore('syncTombstones').put(tb);
      },
      putConflict: async (c) => {
        await tx.objectStore('syncConflicts').put(c);
      },
      putAppliedOp: async (op) => {
        await tx.objectStore('syncAppliedOps').put(op);
      },
    }
  );

  await tx.done;
  return result;
}

export interface AtomicConflictResolutionContext {
  conflict: SyncConflictRecord;
  chosenText: string;
  book?: BookRecord;
  highlight?: Highlight;
  updatedHighlight?: Highlight;
}

/**
 * Resolves a sync conflict inside ONE atomic IndexedDB readwrite transaction:
 * reads the conflict + target book/highlight, updates the local record, enqueues
 * the outbound sync operation (preserving HLC/seq/entityHlcs), and marks the
 * conflict `resolved: true`. Any failure aborts the entire transaction so no
 * partial write can commit.
 */
export async function runAtomicConflictResolutionTransaction(params: {
  conflictId: string;
  now: number;
  chooseText: (conflict: SyncConflictRecord) => string;
  buildOp: (ctx: AtomicConflictResolutionContext) => LocalSyncOpDescriptor | null;
}): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(
    ['books', 'highlights', 'syncState', 'syncOutbox', 'syncTombstones', 'syncConflicts'],
    'readwrite'
  );

  try {
    const conflictStore = tx.objectStore('syncConflicts');
    const conflict = await conflictStore.get(params.conflictId);
    if (!conflict) {
      await tx.done;
      return false;
    }

    const chosenText = params.chooseText(conflict);
    let book: BookRecord | undefined;
    let highlight: Highlight | undefined;
    let updatedHighlight: Highlight | undefined;

    if (conflict.entityType === 'book_notes') {
      const books = await tx.objectStore('books').getAll();
      book = books.find(
        (b) => b.contentSha256?.toLowerCase() === conflict.bookSha256.toLowerCase()
      );
      if (book) {
        await tx.objectStore('books').put({ ...book, personalNotes: chosenText });
      }
    } else if (conflict.entityType === 'highlight_note') {
      const hlId = conflict.entityKey.replace(/^highlight_note:/, '');
      highlight = await tx.objectStore('highlights').get(hlId);
      if (highlight) {
        book = await tx.objectStore('books').get(highlight.bookId);
        updatedHighlight = { ...highlight, note: chosenText, updatedAt: params.now };
        await tx.objectStore('highlights').put(updatedHighlight);
      }
    }

    const op = params.buildOp({
      conflict,
      chosenText,
      book,
      highlight,
      updatedHighlight,
    });
    if (op) {
      await enqueueLocalOpsInTx(
        tx.objectStore('syncState'),
        tx.objectStore('syncOutbox'),
        tx.objectStore('syncTombstones'),
        [op],
        params.now
      );
    }

    await conflictStore.put({ ...conflict, resolved: true });
    await tx.done;
    return true;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborting or inactive
    }
    await tx.done.catch(() => undefined);
    throw err;
  }
}

export async function getAllSyncOutboxItems(): Promise<SyncOutboxItem[]> {
  const db = await getDB();
  return db.getAll('syncOutbox');
}

export async function deleteSyncOutboxItem(opId: string): Promise<void> {
  const db = await getDB();
  await db.delete('syncOutbox', opId);
}

export async function resetStuckInFlightOutboxItems(): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('syncOutbox', 'readwrite');
  const inFlight = await tx.store.index('by-status').getAll('in_flight');
  for (const item of inFlight) {
    await tx.store.put({ ...item, status: 'pending' });
  }
  await tx.done;
}

export async function getSyncSnapshotForInitialEnqueue(): Promise<{
  books: BookRecord[];
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
}> {
  const db = await getDB();
  const [books, bookmarks, highlights, sessions] = await Promise.all([
    db.getAll('books'),
    db.getAll('bookmarks'),
    db.getAll('highlights'),
    db.getAll('sessions'),
  ]);
  return { books, bookmarks, highlights, sessions };
}
