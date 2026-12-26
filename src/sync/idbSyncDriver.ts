import type {
  BookRecord,
  Bookmark,
  Highlight,
  ReadingSession,
} from '../types';
import type {
  PairedDeviceRecord,
  SyncAppliedOpRecord,
  SyncConflictRecord,
  SyncOutboxItem,
  SyncPendingBookRecord,
  SyncStateRecord,
  SyncTombstoneRecord,
} from '../types/sync';
import {
  clearSyncDataOnly,
  deleteSyncOutboxItem,
  enqueueLocalSyncOps,
  enqueueSyncOutboxItem,
  getAllPairedDevices,
  getAllSyncConflicts,
  getAllSyncOutboxItems,
  getAllSyncPendingBooks,
  getAppliedSyncOp,
  getPendingSyncOutboxItems,
  getSyncSnapshotForInitialEnqueue,
  getSyncState,
  markSyncOutboxStatus,
  pruneAppliedSyncOpsBefore,
  putPairedDevice,
  putSyncConflict,
  resetStuckInFlightOutboxItems,
  runAtomicConflictResolutionTransaction,
  runAtomicRemoteSyncTransaction,
  saveSyncState,
  type AtomicConflictResolutionContext,
  type LocalSyncOpDescriptor,
  type RemoteSyncBatchSnapshot,
} from '../storage/db';

export interface RemoteSyncWriteOps {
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

export interface SyncStoreDriver {
  getState: () => Promise<SyncStateRecord | undefined>;
  saveState: (state: SyncStateRecord) => Promise<void>;
  getAllDevices: () => Promise<PairedDeviceRecord[]>;
  putDevice: (device: PairedDeviceRecord) => Promise<void>;
  getPendingOutbox: () => Promise<SyncOutboxItem[]>;
  getAllOutbox: () => Promise<SyncOutboxItem[]>;
  markOutboxStatus: (
    opId: string,
    status: SyncOutboxItem['status'],
    lastError?: string
  ) => Promise<void>;
  updateOutboxRetry: (
    opId: string,
    attempts: number,
    nextRetryAt: number,
    lastError: string
  ) => Promise<void>;
  deleteOutboxItem: (opId: string) => Promise<void>;
  resetStuckInFlight: () => Promise<void>;
  enqueueLocalOps: (ops: LocalSyncOpDescriptor[], now?: number) => Promise<boolean>;
  getPendingBooks: () => Promise<SyncPendingBookRecord[]>;
  getConflicts: () => Promise<SyncConflictRecord[]>;
  putConflict: (conflict: SyncConflictRecord) => Promise<void>;
  resolveConflictAtomically: (params: {
    conflictId: string;
    now: number;
    chooseText: (conflict: SyncConflictRecord) => string;
    buildOp: (ctx: AtomicConflictResolutionContext) => LocalSyncOpDescriptor | null;
  }) => Promise<boolean>;
  getAppliedOp?: (opId: string) => Promise<SyncAppliedOpRecord | undefined>;
  pruneAppliedOpsBefore?: (cutoffMs: number, limit?: number) => Promise<number>;
  getLibrarySnapshot: () => Promise<{
    books: BookRecord[];
    bookmarks: Bookmark[];
    highlights: Highlight[];
    sessions: ReadingSession[];
  }>;
  runAtomicRemoteTx: <T>(
    opIdsToCheck: string[],
    mutator: (
      snapshot: RemoteSyncBatchSnapshot,
      writes: RemoteSyncWriteOps
    ) => Promise<T>
  ) => Promise<T>;
  clearSyncData: () => Promise<void>;
}

export function createIdbSyncStoreDriver(): SyncStoreDriver {
  return {
    getState: getSyncState,
    saveState: saveSyncState,
    getAllDevices: getAllPairedDevices,
    putDevice: putPairedDevice,
    getPendingOutbox: getPendingSyncOutboxItems,
    getAllOutbox: getAllSyncOutboxItems,
    markOutboxStatus: markSyncOutboxStatus,
    async updateOutboxRetry(opId, attempts, nextRetryAt, lastError) {
      const items = await getAllSyncOutboxItems();
      const target = items.find((i) => i.opId === opId);
      if (!target) return;
      await enqueueSyncOutboxItem({
        ...target,
        status: 'pending',
        attempts,
        nextRetryAt,
        lastError,
      });
    },
    deleteOutboxItem: deleteSyncOutboxItem,
    resetStuckInFlight: resetStuckInFlightOutboxItems,
    enqueueLocalOps: enqueueLocalSyncOps,
    getPendingBooks: getAllSyncPendingBooks,
    getConflicts: getAllSyncConflicts,
    putConflict: putSyncConflict,
    resolveConflictAtomically: runAtomicConflictResolutionTransaction,
    getAppliedOp: getAppliedSyncOp,
    pruneAppliedOpsBefore: pruneAppliedSyncOpsBefore,
    getLibrarySnapshot: getSyncSnapshotForInitialEnqueue,
    runAtomicRemoteTx: runAtomicRemoteSyncTransaction,
    clearSyncData: clearSyncDataOnly,
  };
}
