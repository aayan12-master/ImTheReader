import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  AppSettings,
  BookLocation,
  BookRecord,
  Bookmark,
  Highlight,
  ReadingSession,
  ReadingStatus,
} from '../types';
import {
  applyBackupRestoreToDb,
  backfillBookChecksums,
  clearAllLibraryData,
  deleteBookAndAnnotationsWithSync,
  deleteBookmarkWithSync,
  deleteHighlightWithSync,
  enqueueLocalSyncOps,
  getAllBooks,
  getAllBookmarks,
  getAllHighlights,
  getAllSessions,
  getBookFileBuffer,
  saveBookmarkIfUniqueWithSync,
  saveHighlightWithSync,
  saveSessionAndBookWithSync,
  updateBookRecordWithSync,
  type LocalSyncOpDescriptor,
  type PreparedRestoreBook,
} from '../storage/db';
import {
  createBookDeleteSyncOp,
  createBookMetaSyncOp,
  createBookNotesSyncOp,
  createBookProgressSyncOp,
  createBookmarkDeleteSyncOp,
  createBookmarkUpsertSyncOp,
  createHighlightDeleteSyncOp,
  createHighlightUpsertSyncOp,
  createSessionSyncOp,
} from '../sync/syncEngine';
import {
  getActiveSyncEngine,
  notifyLocalSyncMutation,
} from '../sync/syncBridge';
import { importBookFile, type ImportProgress } from '../books/importer';
import { findDuplicateBookmark } from '../books/bookmarks';
import {
  analyzeBackupRestore,
  buildBackupPayload,
  hydrateRestoredHighlights,
  parseAndValidateBackup,
  parseIsoTimestamp,
  sanitizePreferences,
  type BackupRestoreAnalysis,
  type BackupRestoreSummary,
  type ImTheReaderBackupV1,
  type ProgressConflictChoice,
} from '../books/backup';
import { getLocalDateKey } from '../utils/format';
import {
  applyBookProgressUpdate,
  applyReadingSessionIncrement,
  enqueueSerialized,
} from '../books/stateHelpers';

interface ImportResultSummary {
  added: BookRecord[];
  duplicates: BookRecord[];
  attachedBooks: BookRecord[];
  errors: string[];
}

export interface AddBookmarkResult {
  status: 'added' | 'duplicate';
  bookmark: Bookmark;
}

interface LibraryContextValue {
  books: BookRecord[];
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
  isLoading: boolean;
  error: string | null;
  refreshLibrary: () => Promise<void>;
  importFiles: (
    files: FileList | File[],
    onProgress?: (progress: ImportProgress) => void
  ) => Promise<ImportResultSummary>;
  markBookOpened: (bookId: string) => Promise<void>;
  updateProgress: (bookId: string, location: BookLocation) => Promise<void>;
  cacheEpubLocations: (bookId: string, locationsJson: string) => Promise<void>;
  setBookStatus: (bookId: string, status: ReadingStatus) => Promise<void>;
  toggleFavorite: (bookId: string) => Promise<void>;
  updateBookNotes: (bookId: string, notes: string) => Promise<void>;
  removeBook: (bookId: string) => Promise<void>;
  addBookmark: (bookmark: Bookmark) => Promise<AddBookmarkResult>;
  removeBookmark: (id: string) => Promise<void>;
  addHighlight: (highlight: Highlight) => Promise<void>;
  updateHighlight: (highlight: Highlight) => Promise<void>;
  removeHighlight: (id: string) => Promise<void>;
  recordReadingTime: (bookId: string, deltaSeconds: number) => Promise<void>;
  logManualSession: (
    bookId: string,
    minutes: number,
    dateKey?: string
  ) => Promise<void>;
  exportBackup: (settings: AppSettings) => Promise<ImTheReaderBackupV1>;
  previewBackupImport: (
    rawText: string,
    currentSettings: AppSettings
  ) => Promise<BackupRestoreAnalysis>;
  applyBackupRestore: (params: {
    analysis: BackupRestoreAnalysis;
    conflictChoices: Record<string, ProgressConflictChoice>;
    restorePreferences: boolean;
    applyPreferences: (prefs: AppSettings) => void;
  }) => Promise<BackupRestoreSummary>;
  clearLibrary: () => Promise<void>;
}

const LibraryContext = createContext<LibraryContextValue | null>(null);

export const LibraryProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [sessions, setSessions] = useState<ReadingSession[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const booksRef = useRef<BookRecord[]>([]);
  const bookmarksRef = useRef<Bookmark[]>([]);
  const highlightsRef = useRef<Highlight[]>([]);
  const sessionsRef = useRef<ReadingSession[]>([]);
  const bookmarkQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const bookWriteQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const sessionWriteQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  const loadAllFromDb = useCallback(async () => {
    const [b, bm, hl, ses] = await Promise.all([
      getAllBooks(),
      getAllBookmarks(),
      getAllHighlights(),
      getAllSessions(),
    ]);
    booksRef.current = b;
    bookmarksRef.current = bm;
    highlightsRef.current = hl;
    sessionsRef.current = ses;
    setBooks(b);
    setBookmarks(bm);
    setHighlights(hl);
    setSessions(ses);
  }, []);

  const refreshLibrary = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      await loadAllFromDb();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to load local library.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [loadAllFromDb]);

  useEffect(() => {
    void refreshLibrary();
  }, [refreshLibrary]);

  const importFiles = useCallback(
    async (
      files: FileList | File[],
      onProgress?: (progress: ImportProgress) => void
    ): Promise<ImportResultSummary> => {
      const fileArray = Array.from(files);
      const added: BookRecord[] = [];
      const duplicates: BookRecord[] = [];
      const attachedBooks: BookRecord[] = [];
      const errors: string[] = [];
      const knownBooks = [...booksRef.current];

      let attachedAnyPending = false;
      for (const file of fileArray) {
        try {
          const result = await importBookFile(file, onProgress, { knownBooks });
          if (result.status === 'duplicate') {
            if (!duplicates.some((d) => d.id === result.book.id)) {
              duplicates.push(result.book);
            }
          } else {
            added.push(result.book);
            knownBooks.unshift(result.book);
            if (result.attachedPending) {
              attachedAnyPending = true;
              attachedBooks.push(result.book);
            }
          }
        } catch (err) {
          errors.push(
            err instanceof Error ? err.message : `Failed to import ${file.name}`
          );
        }
      }

      if (added.length > 0) {
        if (attachedAnyPending) {
          await loadAllFromDb();
        } else {
          const nextBooks = [...added, ...booksRef.current];
          booksRef.current = nextBooks;
          setBooks(nextBooks);
          const syncOps = added
            .map((book) => createBookMetaSyncOp(book))
            .filter((op): op is LocalSyncOpDescriptor => op !== null);
          if (syncOps.length > 0) {
            const enqueued = await enqueueLocalSyncOps(syncOps).catch(
              () => false
            );
            if (enqueued) notifyLocalSyncMutation();
          }
        }
      }

      return { added, duplicates, attachedBooks, errors };
    },
    [loadAllFromDb]
  );

  const mutateBook = useCallback(
    async (
      bookId: string,
      updater: (book: BookRecord) => BookRecord,
      buildSyncOps?: (updated: BookRecord) => LocalSyncOpDescriptor[]
    ) => {
      let updated: BookRecord | undefined;
      const next = booksRef.current.map((book) => {
        if (book.id !== bookId) return book;
        updated = updater(book);
        return updated;
      });
      if (!updated) return;
      const recordToPersist = updated;
      booksRef.current = next;
      setBooks(next);
      const syncOps = buildSyncOps ? buildSyncOps(recordToPersist) : [];
      const enqueued = await enqueueSerialized(bookWriteQueueRef, () =>
        updateBookRecordWithSync(recordToPersist, syncOps)
      );
      if (enqueued) notifyLocalSyncMutation();
    },
    []
  );

  const markBookOpened = useCallback(
    async (bookId: string) => {
      await mutateBook(
        bookId,
        (book) => ({
          ...book,
          lastOpenedAt: Date.now(),
          status:
            book.status === 'want_to_read' ? 'currently_reading' : book.status,
        }),
        (updated) => {
          const op = createBookMetaSyncOp(updated);
          return op ? [op] : [];
        }
      );
    },
    [mutateBook]
  );

  const updateProgress = useCallback(
    async (bookId: string, location: BookLocation) => {
      await mutateBook(
        bookId,
        (book) => applyBookProgressUpdate(book, location),
        (updated) => {
          const ops: LocalSyncOpDescriptor[] = [];
          const progOp = createBookProgressSyncOp(updated, updated.progress);
          if (progOp) ops.push(progOp);
          return ops;
        }
      );
    },
    [mutateBook]
  );

  const cacheEpubLocations = useCallback(
    async (bookId: string, locationsJson: string) => {
      await mutateBook(bookId, (book) => ({
        ...book,
        epubLocationsCache: locationsJson,
      }));
    },
    [mutateBook]
  );

  const setBookStatus = useCallback(
    async (bookId: string, status: ReadingStatus) => {
      await mutateBook(
        bookId,
        (book) => ({
          ...book,
          status,
          completedAt: status === 'completed' ? Date.now() : undefined,
        }),
        (updated) => {
          const op = createBookMetaSyncOp(updated);
          return op ? [op] : [];
        }
      );
    },
    [mutateBook]
  );

  const toggleFavorite = useCallback(
    async (bookId: string) => {
      await mutateBook(
        bookId,
        (book) => ({
          ...book,
          isFavorite: !book.isFavorite,
        }),
        (updated) => {
          const op = createBookMetaSyncOp(updated);
          return op ? [op] : [];
        }
      );
    },
    [mutateBook]
  );

  const updateBookNotes = useCallback(
    async (bookId: string, personalNotes: string) => {
      await mutateBook(
        bookId,
        (book) => ({
          ...book,
          personalNotes,
        }),
        (updated) => {
          const op = createBookNotesSyncOp(updated, personalNotes);
          return op ? [op] : [];
        }
      );
    },
    [mutateBook]
  );

  const removeBook = useCallback(async (bookId: string) => {
    const book = booksRef.current.find((b) => b.id === bookId);
    const deleteOp = book ? createBookDeleteSyncOp(book) : null;
    const enqueued = await deleteBookAndAnnotationsWithSync(bookId, deleteOp);
    const nextBooks = booksRef.current.filter((b) => b.id !== bookId);
    const nextBookmarks = bookmarksRef.current.filter((bm) => bm.bookId !== bookId);
    const nextHighlights = highlightsRef.current.filter((hl) => hl.bookId !== bookId);
    const nextSessions = sessionsRef.current.filter((s) => s.bookId !== bookId);
    booksRef.current = nextBooks;
    bookmarksRef.current = nextBookmarks;
    highlightsRef.current = nextHighlights;
    sessionsRef.current = nextSessions;
    setBooks(nextBooks);
    setBookmarks(nextBookmarks);
    setHighlights(nextHighlights);
    setSessions(nextSessions);
    if (enqueued) notifyLocalSyncMutation();
  }, []);

  const addBookmark = useCallback(
    (bookmark: Bookmark): Promise<AddBookmarkResult> => {
      const task = bookmarkQueueRef.current
        .catch(() => undefined)
        .then(async (): Promise<AddBookmarkResult> => {
          const book = booksRef.current.find((b) => b.id === bookmark.bookId);
          const bookFormat = book?.format;

          const existingMatch = findDuplicateBookmark(
            bookmarksRef.current,
            bookmark,
            bookFormat
          );
          if (existingMatch) {
            return { status: 'duplicate', bookmark: existingMatch };
          }

          const dbResult = await saveBookmarkIfUniqueWithSync(
            bookmark,
            bookFormat,
            (saved) => createBookmarkUpsertSyncOp(saved, book)
          );
          if (dbResult.status === 'duplicate') {
            return { status: 'duplicate', bookmark: dbResult.bookmark };
          }

          const nextBookmarks = [dbResult.bookmark, ...bookmarksRef.current];
          bookmarksRef.current = nextBookmarks;
          setBookmarks(nextBookmarks);
          if (dbResult.enqueued) notifyLocalSyncMutation();
          return { status: 'added', bookmark: dbResult.bookmark };
        });

      bookmarkQueueRef.current = task;
      return task;
    },
    []
  );

  const removeBookmark = useCallback(async (id: string) => {
    const bm = bookmarksRef.current.find((item) => item.id === id);
    const book = bm ? booksRef.current.find((b) => b.id === bm.bookId) : undefined;
    const enqueued = await deleteBookmarkWithSync(
      id,
      createBookmarkDeleteSyncOp(id, book)
    );
    const nextBookmarks = bookmarksRef.current.filter((item) => item.id !== id);
    bookmarksRef.current = nextBookmarks;
    setBookmarks(nextBookmarks);
    if (enqueued) notifyLocalSyncMutation();
  }, []);

  const addHighlight = useCallback(async (highlight: Highlight) => {
    const book = booksRef.current.find((b) => b.id === highlight.bookId);
    const enqueued = await saveHighlightWithSync(
      highlight,
      createHighlightUpsertSyncOp(highlight, book)
    );
    const nextHighlights = [highlight, ...highlightsRef.current];
    highlightsRef.current = nextHighlights;
    setHighlights(nextHighlights);
    if (enqueued) notifyLocalSyncMutation();
  }, []);

  const updateHighlight = useCallback(async (highlight: Highlight) => {
    const book = booksRef.current.find((b) => b.id === highlight.bookId);
    const enqueued = await saveHighlightWithSync(
      highlight,
      createHighlightUpsertSyncOp(highlight, book)
    );
    const nextHighlights = highlightsRef.current.map((hl) =>
      hl.id === highlight.id ? highlight : hl
    );
    highlightsRef.current = nextHighlights;
    setHighlights(nextHighlights);
    if (enqueued) notifyLocalSyncMutation();
  }, []);

  const removeHighlight = useCallback(async (id: string) => {
    const hl = highlightsRef.current.find((item) => item.id === id);
    const book = hl ? booksRef.current.find((b) => b.id === hl.bookId) : undefined;
    const enqueued = await deleteHighlightWithSync(
      id,
      createHighlightDeleteSyncOp(id, book)
    );
    const nextHighlights = highlightsRef.current.filter((item) => item.id !== id);
    highlightsRef.current = nextHighlights;
    setHighlights(nextHighlights);
    if (enqueued) notifyLocalSyncMutation();
  }, []);

  const recordReadingTime = useCallback(
    async (bookId: string, deltaSeconds: number) => {
      if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return;
      const roundedDelta = Math.round(deltaSeconds);
      if (roundedDelta <= 0) return;

      const dateKey = getLocalDateKey();
      const now = Date.now();
      const { targetSession, nextSessions } = applyReadingSessionIncrement({
        sessions: sessionsRef.current,
        bookId,
        deltaSeconds: roundedDelta,
        dateKey,
        now,
      });

      sessionsRef.current = nextSessions;
      setSessions(nextSessions);

      let updatedBook: BookRecord | null = null;
      const nextBooks = booksRef.current.map((book) => {
        if (book.id !== bookId) return book;
        updatedBook = {
          ...book,
          readingSeconds: (book.readingSeconds ?? 0) + roundedDelta,
        };
        return updatedBook;
      });
      if (updatedBook) {
        booksRef.current = nextBooks;
        setBooks(nextBooks);
      }

      const deviceId = await getActiveSyncEngine()?.getDeviceIdIfReady();
      const sesOp = createSessionSyncOp(
        targetSession,
        updatedBook ?? booksRef.current.find((b) => b.id === bookId),
        deviceId
      );
      const enqueued = await enqueueSerialized(sessionWriteQueueRef, () =>
        saveSessionAndBookWithSync(
          targetSession,
          updatedBook,
          sesOp ? [sesOp] : []
        )
      );
      if (enqueued) notifyLocalSyncMutation();
    },
    []
  );

  const logManualSession = useCallback(
    async (bookId: string, minutes: number, dateKey = getLocalDateKey()) => {
      const seconds = Math.max(60, Math.round(minutes * 60));
      const now = Date.now();
      const session: ReadingSession = {
        id: `ses-manual-${crypto.randomUUID()}`,
        bookId,
        dateKey,
        seconds,
        startedAt: now - seconds * 1000,
        endedAt: now,
        isManual: true,
      };
      const nextSessions = [session, ...sessionsRef.current];
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);

      let updatedBook: BookRecord | null = null;
      const nextBooks = booksRef.current.map((book) => {
        if (book.id !== bookId) return book;
        updatedBook = {
          ...book,
          readingSeconds: (book.readingSeconds ?? 0) + seconds,
        };
        return updatedBook;
      });
      if (updatedBook) {
        booksRef.current = nextBooks;
        setBooks(nextBooks);
      }

      const deviceId = await getActiveSyncEngine()?.getDeviceIdIfReady();
      const sesOp = createSessionSyncOp(
        session,
        updatedBook ?? booksRef.current.find((b) => b.id === bookId),
        deviceId
      );
      const enqueued = await enqueueSerialized(sessionWriteQueueRef, () =>
        saveSessionAndBookWithSync(session, updatedBook, sesOp ? [sesOp] : [])
      );
      if (enqueued) notifyLocalSyncMutation();
    },
    []
  );

  const exportBackup = useCallback(
    async (settings: AppSettings): Promise<ImTheReaderBackupV1> => {
      const [freshBooks, freshBookmarks, freshHighlights, freshSessions] =
        await Promise.all([
          getAllBooks(),
          getAllBookmarks(),
          getAllHighlights(),
          getAllSessions(),
        ]);

      const { payload, backfilledChecksums } = await buildBackupPayload({
        books: freshBooks,
        bookmarks: freshBookmarks,
        highlights: freshHighlights,
        sessions: freshSessions,
        settings,
        getFileBuffer: getBookFileBuffer,
      });

      if (backfilledChecksums.length > 0) {
        await backfillBookChecksums(backfilledChecksums);
        await refreshLibrary();
      }

      return payload;
    },
    [refreshLibrary]
  );

  const previewBackupImport = useCallback(
    async (
      rawText: string,
      currentSettings: AppSettings
    ): Promise<BackupRestoreAnalysis> => {
      const backup = parseAndValidateBackup(rawText);
      const [freshBooks, freshBookmarks, freshHighlights, freshSessions] =
        await Promise.all([
          getAllBooks(),
          getAllBookmarks(),
          getAllHighlights(),
          getAllSessions(),
        ]);

      return analyzeBackupRestore({
        backup,
        books: freshBooks,
        bookmarks: freshBookmarks,
        highlights: freshHighlights,
        sessions: freshSessions,
        currentSettings,
        getFileBuffer: getBookFileBuffer,
      });
    },
    []
  );

  const applyBackupRestore = useCallback(
    async (params: {
      analysis: BackupRestoreAnalysis;
      conflictChoices: Record<string, ProgressConflictChoice>;
      restorePreferences: boolean;
      applyPreferences: (prefs: AppSettings) => void;
    }): Promise<BackupRestoreSummary> => {
      const {
        analysis,
        conflictChoices,
        restorePreferences,
        applyPreferences,
      } = params;

      if (analysis.backfilledChecksums.length > 0) {
        await backfillBookChecksums(analysis.backfilledChecksums);
      }

      const preparedBooks: PreparedRestoreBook[] = [];
      let keptLocalProgressCount = 0;
      let overwroteProgressCount = 0;

      for (const match of analysis.matched) {
        const choice: ProgressConflictChoice = match.hasProgressConflict
          ? conflictChoices[match.localBook.id] ?? 'keep_local'
          : 'use_backup';
        const applyProgress = choice === 'use_backup';

        if (match.hasProgressConflict) {
          if (applyProgress) {
            overwroteProgressCount += 1;
          } else {
            keptLocalProgressCount += 1;
          }
        }

        const buffer = await getBookFileBuffer(match.localBook.id);
        const hydratedHighlights = await hydrateRestoredHighlights({
          book: match.localBook,
          highlights: match.newHighlights,
          buffer,
        });

        const preparedBookmarks: Bookmark[] = match.newBookmarks.map((bm) => ({
          id: bm.id,
          bookId: match.localBook.id,
          title: bm.title,
          location: bm.location,
          createdAt: parseIsoTimestamp(bm.createdAt) ?? Date.now(),
        }));

        const preparedSessions: ReadingSession[] = match.sessionsToMerge.map(
          (ses) => ({
            id: ses.id,
            bookId: match.localBook.id,
            dateKey: ses.dateKey,
            seconds: ses.seconds,
            startedAt: parseIsoTimestamp(ses.startedAt) ?? Date.now(),
            endedAt: parseIsoTimestamp(ses.endedAt) ?? Date.now(),
            ...(ses.isManual ? { isManual: true } : {}),
          })
        );

        preparedBooks.push({
          localBookId: match.localBook.id,
          verifiedSha256: match.verifiedSha256,
          description: match.backupEntry.identity.description,
          applyProgress,
          progress: match.backupEntry.progress,
          bookmarks: preparedBookmarks,
          highlights: hydratedHighlights,
          sessions: preparedSessions,
        });
      }

      const counts = await applyBackupRestoreToDb(preparedBooks);

      if (restorePreferences) {
        applyPreferences(sanitizePreferences(analysis.sanitizedPreferences));
      }

      await refreshLibrary();

      return {
        ...counts,
        keptLocalProgressCount,
        overwroteProgressCount,
        unavailableBooks: analysis.unavailable,
        unsupportedEntries: analysis.unsupportedEntries,
        preferencesRestored: restorePreferences,
      };
    },
    [refreshLibrary]
  );

  const clearLibrary = useCallback(async () => {
    await clearAllLibraryData();
    booksRef.current = [];
    bookmarksRef.current = [];
    highlightsRef.current = [];
    sessionsRef.current = [];
    setBooks([]);
    setBookmarks([]);
    setHighlights([]);
    setSessions([]);
  }, []);

  const contextValue = useMemo<LibraryContextValue>(
    () => ({
      books,
      bookmarks,
      highlights,
      sessions,
      isLoading,
      error,
      refreshLibrary,
      importFiles,
      markBookOpened,
      updateProgress,
      cacheEpubLocations,
      setBookStatus,
      toggleFavorite,
      updateBookNotes,
      removeBook,
      addBookmark,
      removeBookmark,
      addHighlight,
      updateHighlight,
      removeHighlight,
      recordReadingTime,
      logManualSession,
      exportBackup,
      previewBackupImport,
      applyBackupRestore,
      clearLibrary,
    }),
    [
      books,
      bookmarks,
      highlights,
      sessions,
      isLoading,
      error,
      refreshLibrary,
      importFiles,
      markBookOpened,
      updateProgress,
      cacheEpubLocations,
      setBookStatus,
      toggleFavorite,
      updateBookNotes,
      removeBook,
      addBookmark,
      removeBookmark,
      addHighlight,
      updateHighlight,
      removeHighlight,
      recordReadingTime,
      logManualSession,
      exportBackup,
      previewBackupImport,
      applyBackupRestore,
      clearLibrary,
    ]
  );

  return (
    <LibraryContext.Provider value={contextValue}>
      {children}
    </LibraryContext.Provider>
  );
};

export function useLibrary(): LibraryContextValue {
  const ctx = useContext(LibraryContext);
  if (!ctx) throw new Error('useLibrary must be used inside LibraryProvider');
  return ctx;
}
