import type {
  AppSettings,
  BookLocation,
  BookRecord,
  Bookmark,
  Highlight,
  HighlightStyle,
  ReadingSession,
} from '../types';
import {
  SYNC_MAX_DESCRIPTION_CHARS,
  SYNC_MAX_NOTE_BYTES,
  SYNC_MAX_QUOTE_CHARS,
  type EncryptedSyncPacket,
  type PairedDeviceRecord,
  type SyncEntityHlcIndex,
  type SyncOperationPayload,
  type SyncPendingBookRecord,
  type SyncStateRecord,
  type SyncStatus,
  type SyncTombstoneRecord,
} from '../types/sync';
import {
  computePairingLookupId,
  decryptSyncPayload,
  derivePairingSasCode,
  derivePairingWrapKey,
  encryptSyncPayload,
  generateDeviceIdentityKeys,
  generateEphemeralEcdhKeyPair,
  generatePairingCode,
  generateSyncGroupKey,
  signSyncRequest,
  unwrapSyncKeyForEpochRotation,
  unwrapSyncKeyWithKey,
  wrapSyncKeyForEpochRotation,
  wrapSyncKeyWithKey,
} from './crypto';
import { compareHlc, createHlcGenerator } from './hlc';
import {
  assertNoForbiddenSyncData,
  buildPerDeviceSessionId,
  buildTombstoneKey,
  mergeBookMeta,
  mergeBookProgress,
  mergeBookmark,
  mergeConcurrentText,
  mergeHighlight,
  mergeHighlightStyle,
  mergePreferenceField,
  mergeReadingSession,
} from './merge';
import {
  applySyncablePrefField,
  readPrefJournal,
  removePrefJournalEntriesById,
  type SyncKeyValueStorage,
} from './prefJournal';
import {
  RelayHttpError,
  RelayTransport,
  normalizeRelayBaseUrl,
} from './transport';
import {
  emptyEntityHlcs,
  normalizeEntityHlcs,
  type LocalSyncOpDescriptor,
} from '../storage/db';
import type { SyncStoreDriver } from './idbSyncDriver';

const BACKOFF_STEPS_MS = [5_000, 15_000, 45_000, 120_000, 300_000];
const PUSH_BATCH_SIZE = 25;
const MAX_PULL_PAGES_PER_CYCLE = 20;
const textEncoder = new TextEncoder();

export interface PendingInitiatorPairing {
  pairingId: string;
  serverUrl: string;
  code: string;
  lookupId: string;
  expiresAt: number;
  status: 'waiting' | 'claimed' | 'approved' | 'expired';
  sasCode?: string;
  claimerDeviceId?: string;
  claimerPubSignJwk?: JsonWebKey;
  claimerEPubJwk?: JsonWebKey;
}

export interface PendingJoinerPairing {
  pairingId: string;
  serverUrl: string;
  code: string;
  lookupId: string;
  expiresAt: number;
  sasCode: string;
  initiatorEPubJwk: JsonWebKey;
  initiatorPubSignJwk: JsonWebKey;
}

export interface SyncStatusSnapshot {
  status: SyncStatus;
  enabled: boolean;
  paired: boolean;
  deviceId: string;
  deviceName: string;
  groupId?: string;
  serverUrl?: string;
  keyEpoch: number;
  lastSyncedAt?: number;
  pendingOutboxCount: number;
  conflictCount: number;
  pendingBookCount: number;
  lastError?: string;
}

export interface SyncEngineOptions {
  store: SyncStoreDriver;
  storage?: SyncKeyValueStorage | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  isOnline?: () => boolean;
  defaultDeviceName?: string;
  getSettings: () => AppSettings;
  onRemoteSettingsApplied: (next: AppSettings) => void;
  onRemoteLibraryChanged: () => Promise<void> | void;
  onStatusChanged?: (snapshot: SyncStatusSnapshot) => void;
}

export interface SyncResultSummary {
  pushed: number;
  pulled: number;
  acked: number;
  applied: number;
  skippedDuplicates: number;
  conflictsCreated: number;
  retentionGapTriggered: boolean;
  rotatedToEpoch?: number;
}

function defaultDeviceLabel(): string {
  if (typeof navigator !== 'undefined' && navigator.platform) {
    return `ImTheReader (${navigator.platform})`;
  }
  return 'ImTheReader Device';
}

function computeBackoffMs(attempts: number, retryAfterSec?: number): number {
  const base = BACKOFF_STEPS_MS[Math.min(Math.max(0, attempts - 1), BACKOFF_STEPS_MS.length - 1)];
  const jittered = Math.round(base * (0.85 + Math.random() * 0.3));
  const retryMs = retryAfterSec ? retryAfterSec * 1000 : 0;
  return Math.min(300_000, Math.max(jittered, retryMs));
}

function sanitizeBookMetaForSync(book: BookRecord): Record<string, unknown> {
  return {
    title: book.title,
    ...(book.subtitle !== undefined ? { subtitle: book.subtitle } : {}),
    author: book.author,
    description: (book.description ?? '').slice(0, SYNC_MAX_DESCRIPTION_CHARS),
    categories: Array.isArray(book.categories) ? book.categories : [],
    format: book.format,
    ...(book.language !== undefined ? { language: book.language } : {}),
    ...(book.publisher !== undefined ? { publisher: book.publisher } : {}),
    fileSize: book.fileSize,
    ...(book.pageCount !== undefined ? { pageCount: book.pageCount } : {}),
    ...(book.chapterCount !== undefined ? { chapterCount: book.chapterCount } : {}),
    ...(book.estimatedMinutes !== undefined
      ? { estimatedMinutes: book.estimatedMinutes }
      : {}),
    status: book.status,
    isFavorite: book.isFavorite,
    addedAt: book.addedAt,
    ...(book.lastOpenedAt !== undefined ? { lastOpenedAt: book.lastOpenedAt } : {}),
    ...(book.completedAt !== undefined ? { completedAt: book.completedAt } : {}),
  };
}

function sanitizeHighlightForSync(
  hl: Highlight,
  bookSha256: string
): Record<string, unknown> {
  const safeQuote = hl.quote.slice(0, SYNC_MAX_QUOTE_CHARS);
  let safeNote = hl.note ?? '';
  while (textEncoder.encode(safeNote).byteLength > SYNC_MAX_NOTE_BYTES) {
    safeNote = safeNote.slice(0, Math.max(0, safeNote.length - 64));
  }
  return {
    id: hl.id,
    bookSha256: bookSha256.toLowerCase(),
    quote: safeQuote,
    note: safeNote,
    color: hl.color,
    ...(hl.customColor ? { customColor: hl.customColor } : {}),
    ...(hl.styleId ? { styleId: hl.styleId } : {}),
    ...(hl.purposeLabel ? { purposeLabel: hl.purposeLabel } : {}),
    createdAt: hl.createdAt,
    updatedAt: hl.updatedAt,
    ...(hl.cfiRange !== undefined ? { cfiRange: hl.cfiRange } : {}),
    ...(hl.chapterIndex !== undefined ? { chapterIndex: hl.chapterIndex } : {}),
    ...(hl.startOffset !== undefined ? { startOffset: hl.startOffset } : {}),
    ...(hl.endOffset !== undefined ? { endOffset: hl.endOffset } : {}),
    locationLabel: hl.locationLabel,
    percentage: hl.percentage,
  };
}

function sanitizeBookmarkForSync(
  bm: Bookmark,
  bookSha256: string
): Record<string, unknown> {
  return {
    id: bm.id,
    bookSha256: bookSha256.toLowerCase(),
    title: bm.title,
    location: bm.location,
    createdAt: bm.createdAt,
  };
}

export function buildSyncSessionIdForLocal(
  session: ReadingSession,
  bookSha256: string,
  localDeviceId: string
): string {
  if (session.isManual) return session.id;
  // Detect already-tagged remote session IDs (`ses-<localBookId>-<YYYY-MM-DD>-<deviceId>`)
  const remoteMatch = session.id.match(/^ses-.+-(\d{4}-\d{2}-\d{2})-(.+)$/);
  if (remoteMatch && session.id.startsWith(`ses-${session.bookId}-${session.dateKey}-`)) {
    return buildPerDeviceSessionId(bookSha256, session.dateKey, remoteMatch[2]);
  }
  return buildPerDeviceSessionId(bookSha256, session.dateKey, localDeviceId);
}

function resolveLocalSessionIdFromSync(
  syncSession: ReadingSession,
  localBookId: string,
  bookSha256: string,
  localDeviceId: string
): string {
  if (syncSession.isManual) return syncSession.id;
  const prefix = `ses-${bookSha256.toLowerCase()}-${syncSession.dateKey}-`;
  if (syncSession.id.startsWith(prefix)) {
    const originDevice = syncSession.id.slice(prefix.length);
    if (originDevice === localDeviceId) {
      return `ses-${localBookId}-${syncSession.dateKey}`;
    }
    return `ses-${localBookId}-${syncSession.dateKey}-${originDevice}`;
  }
  return `ses-${localBookId}-${syncSession.dateKey}`;
}

export function createBookMetaSyncOp(book: BookRecord): LocalSyncOpDescriptor | null {
  if (!book.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'book_meta',
    entityId: sha,
    bookSha256: sha,
    action: 'upsert',
    data: sanitizeBookMetaForSync(book),
  };
}

export function createBookProgressSyncOp(
  book: BookRecord,
  location: BookLocation
): LocalSyncOpDescriptor | null {
  if (!book.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'book_progress',
    entityId: sha,
    bookSha256: sha,
    action: 'upsert',
    coalesceProgress: true,
    data: {
      format: book.format,
      location: {
        ...location,
        percentage: Math.max(0, Math.min(100, Math.round(location.percentage))),
      },
    },
  };
}

export function createBookNotesSyncOp(
  book: BookRecord,
  personalNotes: string
): LocalSyncOpDescriptor | null {
  if (!book.contentSha256) return null;
  // Never abort a local note save if notes exceed the per-packet sync safety cap.
  if (textEncoder.encode(personalNotes).byteLength > SYNC_MAX_NOTE_BYTES * 4) {
    return null;
  }
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'book_notes',
    entityId: sha,
    bookSha256: sha,
    action: 'upsert',
    includeBaseHlc: 'book_notes',
    data: { personalNotes },
  };
}

export function createBookDeleteSyncOp(book: BookRecord): LocalSyncOpDescriptor | null {
  if (!book.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'book_meta',
    entityId: sha,
    bookSha256: sha,
    action: 'delete',
    recordTombstone: true,
    data: { libraryRemoved: true },
  };
}

export function createBookmarkUpsertSyncOp(
  bookmark: Bookmark,
  book: BookRecord | undefined
): LocalSyncOpDescriptor | null {
  if (!book?.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'bookmark',
    entityId: bookmark.id,
    bookSha256: sha,
    action: 'upsert',
    data: sanitizeBookmarkForSync(bookmark, sha),
  };
}

export function createBookmarkDeleteSyncOp(
  bookmarkId: string,
  book: BookRecord | undefined
): LocalSyncOpDescriptor | null {
  if (!book?.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'bookmark',
    entityId: bookmarkId,
    bookSha256: sha,
    action: 'delete',
    recordTombstone: true,
  };
}

export function createHighlightUpsertSyncOp(
  highlight: Highlight,
  book: BookRecord | undefined
): LocalSyncOpDescriptor | null {
  if (!book?.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'highlight',
    entityId: highlight.id,
    bookSha256: sha,
    action: 'upsert',
    includeBaseHlc: 'highlight_note',
    data: sanitizeHighlightForSync(highlight, sha),
  };
}

export function createHighlightDeleteSyncOp(
  highlightId: string,
  book: BookRecord | undefined
): LocalSyncOpDescriptor | null {
  if (!book?.contentSha256) return null;
  const sha = book.contentSha256.toLowerCase();
  return {
    entityType: 'highlight',
    entityId: highlightId,
    bookSha256: sha,
    action: 'delete',
    recordTombstone: true,
  };
}

export function createSessionSyncOp(
  session: ReadingSession,
  book: BookRecord | undefined,
  localDeviceId: string | undefined
): LocalSyncOpDescriptor | null {
  if (!book?.contentSha256 || !localDeviceId) return null;
  const sha = book.contentSha256.toLowerCase();
  const syncId = buildSyncSessionIdForLocal(session, sha, localDeviceId);
  return {
    entityType: 'session',
    entityId: syncId,
    bookSha256: sha,
    action: 'upsert',
    data: {
      id: syncId,
      bookSha256: sha,
      dateKey: session.dateKey,
      seconds: Math.round(session.seconds),
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      ...(session.isManual ? { isManual: true } : {}),
    },
  };
}

function makeEmptyPendingBook(
  sha256: string,
  format: 'epub' | 'txt',
  hlc: string,
  now: number
): SyncPendingBookRecord {
  return {
    sha256: sha256.toLowerCase(),
    format,
    title: 'Pending Book',
    author: 'Unknown Author',
    fileSize: 0,
    status: 'want_to_read',
    isFavorite: false,
    personalNotes: '',
    addedAt: now,
    progress: { percentage: 0, label: 'Not started' },
    readingSeconds: 0,
    bookmarks: [],
    highlights: [],
    sessions: [],
    updatedHlc: hlc,
    awaitingLocalFile: true,
  };
}

function getKeyForEpoch(state: SyncStateRecord, epoch: number): CryptoKey | undefined {
  if (state.keyEpoch === epoch && state.syncKey) {
    return state.syncKey;
  }
  return state.previousSyncKeys?.[epoch];
}

export class SyncEngine {
  readonly #store: SyncStoreDriver;
  readonly #storage: SyncKeyValueStorage | null;
  readonly #fetchImpl?: typeof fetch;
  readonly #now: () => number;
  readonly #isOnline: () => boolean;
  readonly #defaultDeviceName: string;
  readonly #getSettings: () => AppSettings;
  readonly #onRemoteSettingsApplied: (next: AppSettings) => void;
  readonly #onRemoteLibraryChanged: () => Promise<void> | void;
  readonly #onStatusChanged?: (snapshot: SyncStatusSnapshot) => void;

  #status: SyncStatus = 'disabled';
  #activeSyncPromise: Promise<SyncResultSummary> | null = null;
  #syncRequestedAgain = false;
  #pendingInitSession: {
    session: PendingInitiatorPairing;
    ephemeralPrivateKey: CryptoKey;
    ephemeralPublicJwk: JsonWebKey;
    syncKey: CryptoKey;
    groupId: string;
    keyEpoch: number;
  } | null = null;
  #pendingJoinSession: {
    session: PendingJoinerPairing;
    ephemeralPrivateKey: CryptoKey;
    ephemeralPublicJwk: JsonWebKey;
  } | null = null;

  constructor(options: SyncEngineOptions) {
    this.#store = options.store;
    this.#storage =
      options.storage !== undefined
        ? options.storage
        : typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null;
    this.#fetchImpl = options.fetchImpl;
    this.#now = options.now ?? (() => Date.now());
    this.#isOnline =
      options.isOnline ??
      (() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
    this.#defaultDeviceName = options.defaultDeviceName ?? defaultDeviceLabel();
    this.#getSettings = options.getSettings;
    this.#onRemoteSettingsApplied = options.onRemoteSettingsApplied;
    this.#onRemoteLibraryChanged = options.onRemoteLibraryChanged;
    this.#onStatusChanged = options.onStatusChanged;
  }

  #createTransport(serverUrl: string): RelayTransport {
    return new RelayTransport({
      baseUrl: serverUrl,
      fetchImpl: this.#fetchImpl,
      now: this.#now,
    });
  }

  async ensureInitialized(): Promise<SyncStateRecord> {
    let state = await this.#store.getState();
    if (!state) {
      const keys = await generateDeviceIdentityKeys();
      state = {
        key: 'local',
        enabled: false,
        deviceId: `dev-${crypto.randomUUID()}`,
        deviceName: this.#defaultDeviceName,
        keyEpoch: 1,
        nextSeq: 1,
        entityHlcs: emptyEntityHlcs(),
        identitySignPublicKey: keys.signPublicKey,
        identitySignPrivateKey: keys.signPrivateKey,
        identitySignPublicJwk: keys.signPublicJwk,
        identityEcdhPublicKey: keys.ecdhPublicKey,
        identityEcdhPrivateKey: keys.ecdhPrivateKey,
        identityEcdhPublicJwk: keys.ecdhPublicJwk,
      };
      await this.#store.saveState(state);
    } else if (!state.identitySignPrivateKey || !state.identityEcdhPrivateKey) {
      const keys = await generateDeviceIdentityKeys();
      state = {
        ...state,
        identitySignPublicKey: keys.signPublicKey,
        identitySignPrivateKey: keys.signPrivateKey,
        identitySignPublicJwk: keys.signPublicJwk,
        identityEcdhPublicKey: keys.ecdhPublicKey,
        identityEcdhPrivateKey: keys.ecdhPrivateKey,
        identityEcdhPublicJwk: keys.ecdhPublicJwk,
      };
      await this.#store.saveState(state);
    }

    await this.#store.resetStuckInFlight();
    await this.drainPrefJournal();
    await this.#emitStatus(state);
    return state;
  }

  async getStatusSnapshot(): Promise<SyncStatusSnapshot> {
    const state = await this.#store.getState();
    const [pendingOutbox, conflicts, pendingBooks] = await Promise.all([
      this.#store.getPendingOutbox(),
      this.#store.getConflicts(),
      this.#store.getPendingBooks(),
    ]);

    const paired = Boolean(state?.groupId && state?.syncKey && state?.serverUrl);
    let computedStatus: SyncStatus = this.#status;
    if (!state?.enabled) {
      computedStatus = 'disabled';
    } else if (this.#pendingInitSession || this.#pendingJoinSession) {
      computedStatus = 'waiting_for_device';
    } else if (!paired) {
      computedStatus = 'not_connected';
    } else if (this.#activeSyncPromise) {
      computedStatus = 'synchronizing';
    } else if (!this.#isOnline() && pendingOutbox.length > 0) {
      computedStatus = 'offline_pending';
    } else if (state.lastError) {
      computedStatus = 'error';
    } else if (state.lastSyncedAt) {
      computedStatus = 'synced';
    } else {
      computedStatus = 'paired';
    }

    return {
      status: computedStatus,
      enabled: Boolean(state?.enabled),
      paired,
      deviceId: state?.deviceId ?? '',
      deviceName: state?.deviceName ?? this.#defaultDeviceName,
      groupId: state?.groupId,
      serverUrl: state?.serverUrl,
      keyEpoch: state?.keyEpoch ?? 1,
      lastSyncedAt: state?.lastSyncedAt,
      pendingOutboxCount: pendingOutbox.length,
      conflictCount: conflicts.filter((c) => !c.resolved).length,
      pendingBookCount: pendingBooks.filter((p) => !p.libraryRemoved).length,
      lastError: state?.lastError,
    };
  }

  async #emitStatus(stateOverride?: SyncStateRecord): Promise<void> {
    if (!this.#onStatusChanged) return;
    if (stateOverride) {
      const snap = await this.getStatusSnapshot();
      this.#onStatusChanged(snap);
      return;
    }
    this.#onStatusChanged(await this.getStatusSnapshot());
  }

  async getDeviceIdIfReady(): Promise<string | undefined> {
    const state = await this.#store.getState();
    return state?.deviceId;
  }

  async setDeviceName(name: string): Promise<void> {
    const clean = name.trim().slice(0, 64);
    if (!clean) return;
    const state = await this.ensureInitialized();
    const updated: SyncStateRecord = { ...state, deviceName: clean };
    await this.#store.saveState(updated);
    if (updated.enabled && updated.groupId && updated.syncKey) {
      await this.enqueueDeviceMeta(updated);
    }
    await this.#emitStatus(updated);
  }

  /**
   * Enables or pauses sync without deleting paired devices, identity keys,
   * local books, or pending outbox changes.
   */
  async setEnabled(enabled: boolean): Promise<void> {
    const state = await this.ensureInitialized();
    const updated: SyncStateRecord = {
      ...state,
      enabled,
      ...(enabled ? { lastError: undefined } : {}),
    };
    await this.#store.saveState(updated);
    if (!enabled) {
      this.#pendingInitSession = null;
      this.#pendingJoinSession = null;
      this.#status = 'disabled';
      await this.#emitStatus(updated);
      return;
    }

    await this.drainPrefJournal();
    if (updated.groupId && updated.syncKey && updated.serverUrl && this.#isOnline()) {
      await this.#emitStatus(updated);
      await this.syncNow().catch(() => undefined);
    } else {
      await this.#emitStatus(updated);
    }
  }

  /**
   * Drains durable localStorage preference/style changes into IndexedDB syncOutbox,
   * removing journal entries strictly AFTER IndexedDB enqueue resolves.
   */
  async drainPrefJournal(): Promise<number> {
    const entries = readPrefJournal(this.#storage);
    if (entries.length === 0) return 0;

    const state = await this.#store.getState();
    if (!state || !state.enabled || !state.groupId || !state.syncKey) {
      return 0;
    }

    const ops: LocalSyncOpDescriptor[] = [];
    const drainedIds: string[] = [];

    for (const entry of entries) {
      if (entry.kind === 'preference') {
        ops.push({
          entityType: 'preference',
          entityId: entry.fieldKey,
          action: 'upsert',
          data: { fieldKey: entry.fieldKey, value: entry.value },
        });
        drainedIds.push(entry.id);
      } else {
        ops.push({
          entityType: 'highlight_style',
          entityId: entry.styleId,
          action: entry.action,
          recordTombstone: entry.action === 'delete',
          ...(entry.style ? { data: { style: entry.style } } : {}),
        });
        drainedIds.push(entry.id);
      }
    }

    if (ops.length === 0) return 0;
    const enqueued = await this.#store.enqueueLocalOps(ops, this.#now());
    if (enqueued) {
      removePrefJournalEntriesById(drainedIds, this.#storage);
      return drainedIds.length;
    }
    return 0;
  }

  async enqueueDeviceMeta(
    state: SyncStateRecord,
    extra?: { rosterSig?: string; roster?: Array<Record<string, unknown>> }
  ): Promise<void> {
    if (!state.identitySignPublicJwk || !state.identityEcdhPublicJwk) return;
    await this.#store.enqueueLocalOps(
      [
        {
          entityType: 'device_meta',
          entityId: state.deviceId,
          action: 'upsert',
          data: {
            deviceId: state.deviceId,
            name: state.deviceName,
            identitySignPubJwk: state.identitySignPublicJwk,
            identityEcdhPubJwk: state.identityEcdhPublicJwk,
            ...(extra?.rosterSig ? { rosterSig: extra.rosterSig } : {}),
            ...(extra?.roster ? { roster: extra.roster } : {}),
          },
        },
      ],
      this.#now()
    );
  }

  /**
   * Enqueues a full local library + preferences metadata snapshot for initial sync
   * or retention-gap recovery. Strictly excludes ebook binaries, cover artwork,
   * rendering caches, and device-local preferences.
   */
  async enqueueFullLibrarySnapshot(): Promise<number> {
    const state = await this.#store.getState();
    if (!state || !state.enabled || !state.groupId || !state.syncKey) {
      return 0;
    }

    const { books, bookmarks, highlights, sessions } =
      await this.#store.getLibrarySnapshot();
    const bookById = new Map<string, BookRecord>();
    const ops: LocalSyncOpDescriptor[] = [];

    for (const book of books) {
      bookById.set(book.id, book);
      const metaOp = createBookMetaSyncOp(book);
      if (metaOp) ops.push(metaOp);
      if (book.progress && (book.progress.percentage > 0 || book.progress.cfi || book.progress.charOffset)) {
        const progOp = createBookProgressSyncOp(book, book.progress);
        if (progOp) ops.push(progOp);
      }
      if (book.personalNotes && book.personalNotes.trim().length > 0) {
        const notesOp = createBookNotesSyncOp(book, book.personalNotes);
        if (notesOp) ops.push(notesOp);
      }
    }

    for (const bm of bookmarks) {
      const op = createBookmarkUpsertSyncOp(bm, bookById.get(bm.bookId));
      if (op) ops.push(op);
    }

    for (const hl of highlights) {
      const op = createHighlightUpsertSyncOp(hl, bookById.get(hl.bookId));
      if (op) ops.push(op);
    }

    for (const ses of sessions) {
      const op = createSessionSyncOp(ses, bookById.get(ses.bookId), state.deviceId);
      if (op) ops.push(op);
    }

    const settings = this.#getSettings();
    const prefEntries: Array<[string, unknown]> = [
      ['readerName', settings.readerName],
      ['websiteAppearance', settings.websiteAppearance],
      ...Object.entries(settings.reader).map(([k, v]): [string, unknown] => [`reader.${k}`, v]),
      ...Object.entries(settings.goals).map(([k, v]): [string, unknown] => [`goals.${k}`, v]),
    ];
    for (const [fieldKey, value] of prefEntries) {
      ops.push({
        entityType: 'preference',
        entityId: fieldKey,
        action: 'upsert',
        data: { fieldKey, value },
      });
    }

    for (const style of settings.highlightStyles) {
      ops.push({
        entityType: 'highlight_style',
        entityId: style.id,
        action: 'upsert',
        data: { style },
      });
    }

    if (ops.length > 0) {
      await this.#store.enqueueLocalOps(ops, this.#now());
    }
    return ops.length;
  }

  // --- Pairing Lifecycle (mandatory 6-digit SAS verification) ---

  async startPairingAsInitiator(params: {
    serverUrl: string;
    deviceName?: string;
    ttlMs?: number;
  }): Promise<PendingInitiatorPairing> {
    const cleanUrl = normalizeRelayBaseUrl(params.serverUrl);
    let state = await this.ensureInitialized();
    if (params.deviceName?.trim()) {
      state = { ...state, deviceName: params.deviceName.trim().slice(0, 64) };
    }

    const groupId = state.groupId ?? `grp-${crypto.randomUUID()}`;
    const syncKey = state.syncKey ?? (await generateSyncGroupKey());
    const code = generatePairingCode();
    const lookupId = await computePairingLookupId(code);
    const eph = await generateEphemeralEcdhKeyPair();
    const transport = this.#createTransport(cleanUrl);

    const initRes = await transport.pairInit(
      {
        deviceId: state.deviceId,
        signPrivateKey: state.identitySignPrivateKey!,
      },
      {
        lookupId,
        groupId,
        ePubA: eph.publicJwk,
        pubSignA: state.identitySignPublicJwk,
        ttlMs: params.ttlMs,
      }
    );

    const nextState: SyncStateRecord = {
      ...state,
      enabled: true,
      serverUrl: cleanUrl,
      groupId: initRes.groupId,
      syncKey,
      keyEpoch: initRes.currentKeyEpoch,
      lastError: undefined,
    };
    await this.#store.saveState(nextState);
    await this.#store.putDevice({
      deviceId: nextState.deviceId,
      name: nextState.deviceName,
      identitySignPubJwk: nextState.identitySignPublicJwk!,
      identityEcdhPubJwk: nextState.identityEcdhPublicJwk!,
      pairedAt: this.#now(),
      isCurrentDevice: true,
    });

    const session: PendingInitiatorPairing = {
      pairingId: initRes.pairingId,
      serverUrl: cleanUrl,
      code,
      lookupId,
      expiresAt: initRes.expiresAt,
      status: 'waiting',
    };

    this.#pendingInitSession = {
      session,
      ephemeralPrivateKey: eph.privateKey,
      ephemeralPublicJwk: eph.publicJwk,
      syncKey,
      groupId: initRes.groupId,
      keyEpoch: initRes.currentKeyEpoch,
    };
    this.#status = 'waiting_for_device';
    await this.#emitStatus(nextState);
    return { ...session };
  }

  async pollInitiatorPairingStatus(): Promise<PendingInitiatorPairing> {
    const active = this.#pendingInitSession;
    if (!active) {
      throw new Error('No active pairing session on this device.');
    }
    const state = await this.#store.getState();
    if (!state?.identitySignPrivateKey) {
      throw new Error('Sync identity keys are unavailable.');
    }

    const transport = this.#createTransport(active.session.serverUrl);
    const res = await transport.pairStatus(
      { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey },
      active.session.pairingId
    );

    active.session.status = res.status;
    if (res.status === 'claimed' && res.ePubB && res.pubSignB && res.claimerDeviceId) {
      const sasCode = await derivePairingSasCode({
        ephemeralPrivateKey: active.ephemeralPrivateKey,
        peerEphemeralPubJwk: res.ePubB,
        initiatorPubJwk: active.ephemeralPublicJwk,
        claimerPubJwk: res.ePubB,
      });
      active.session.sasCode = sasCode;
      active.session.claimerDeviceId = res.claimerDeviceId;
      active.session.claimerPubSignJwk = res.pubSignB;
      active.session.claimerEPubJwk = res.ePubB;
    }

    if (res.status === 'expired') {
      this.#pendingInitSession = null;
      await this.#emitStatus(state);
    }

    return { ...active.session };
  }

  async approvePairing(params: { sasConfirmed: boolean }): Promise<void> {
    if (!params.sasConfirmed) {
      throw new Error(
        'Please confirm that the 6-digit verification code matches on both devices before approving.'
      );
    }
    const active = this.#pendingInitSession;
    if (
      !active ||
      active.session.status !== 'claimed' ||
      !active.session.claimerDeviceId ||
      !active.session.claimerPubSignJwk ||
      !active.session.claimerEPubJwk
    ) {
      throw new Error('Pairing session is not ready to approve.');
    }

    const state = await this.#store.getState();
    if (!state?.identitySignPrivateKey || !state.identitySignPublicJwk) {
      throw new Error('Sync identity keys are unavailable.');
    }

    const wrapKey = await derivePairingWrapKey({
      ephemeralPrivateKey: active.ephemeralPrivateKey,
      peerEphemeralPubJwk: active.session.claimerEPubJwk,
      rawCode: active.session.code,
      lookupId: active.session.lookupId,
    });

    const wrappedBundle = await wrapSyncKeyWithKey({
      syncKey: active.syncKey,
      wrapKey,
      purpose: 'pair_wrap',
      contextId: active.session.pairingId,
      fromDeviceId: state.deviceId,
      toDeviceId: active.session.claimerDeviceId,
      keyEpoch: active.keyEpoch,
    });

    const existingDevices = await this.#store.getAllDevices();
    const roster = existingDevices
      .filter((d) => !d.revokedAt)
      .map((d) => ({
        deviceId: d.deviceId,
        name: d.name,
        identitySignPubJwk: d.identitySignPubJwk,
        identityEcdhPubJwk: d.identityEcdhPubJwk,
      }));
    const rosterSig = await signSyncRequest({
      privateKey: state.identitySignPrivateKey,
      method: 'POST',
      path: `/roster/${active.groupId}`,
      bodyText: JSON.stringify(roster),
      timestampMs: this.#now(),
      nonce: `roster-${crypto.randomUUID()}`,
    });

    const transport = this.#createTransport(active.session.serverUrl);
    await transport.pairApprove(
      { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey },
      active.session.pairingId,
      {
        claimerDeviceId: active.session.claimerDeviceId,
        claimerPubSignJwk: active.session.claimerPubSignJwk,
        wrappedBundle,
        rosterSig,
      }
    );

    // Register peer locally (its name and long-term ECDH key arrive via encrypted device_meta)
    await this.#store.putDevice({
      deviceId: active.session.claimerDeviceId,
      name: 'Paired Device',
      identitySignPubJwk: active.session.claimerPubSignJwk,
      identityEcdhPubJwk: active.session.claimerEPubJwk, // replaced with long-term key on device_meta receipt
      pairedAt: this.#now(),
      isCurrentDevice: false,
    });

    // Clear ephemeral pairing keys & code from memory immediately
    this.#pendingInitSession = null;

    // Push own device_meta + full initial metadata snapshot to new peer
    await this.enqueueDeviceMeta(state, { rosterSig, roster });
    await this.enqueueFullLibrarySnapshot();
    await this.#emitStatus(state);
    await this.syncNow();
  }

  async cancelPairing(): Promise<void> {
    const active = this.#pendingInitSession;
    this.#pendingInitSession = null;
    this.#pendingJoinSession = null;

    if (active) {
      const state = await this.#store.getState();
      if (state?.identitySignPrivateKey) {
        const transport = this.#createTransport(active.session.serverUrl);
        await transport
          .pairCancel(
            { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey },
            active.session.pairingId
          )
          .catch(() => undefined);
      }
    }
    await this.#emitStatus();
  }

  async claimPairingAsJoiner(params: {
    serverUrl: string;
    code: string;
    deviceName?: string;
  }): Promise<PendingJoinerPairing> {
    const cleanUrl = normalizeRelayBaseUrl(params.serverUrl);
    let state = await this.ensureInitialized();
    if (params.deviceName?.trim()) {
      state = { ...state, deviceName: params.deviceName.trim().slice(0, 64) };
      await this.#store.saveState(state);
    }

    const lookupId = await computePairingLookupId(params.code);
    const eph = await generateEphemeralEcdhKeyPair();
    const transport = this.#createTransport(cleanUrl);

    // Zero plaintext device name leaves device during unencrypted claim step.
    const claimRes = await transport.pairClaim(
      { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey! },
      {
        lookupId,
        ePubB: eph.publicJwk,
        pubSignB: state.identitySignPublicJwk!,
      }
    );

    const sasCode = await derivePairingSasCode({
      ephemeralPrivateKey: eph.privateKey,
      peerEphemeralPubJwk: claimRes.ePubA,
      initiatorPubJwk: claimRes.ePubA,
      claimerPubJwk: eph.publicJwk,
    });

    const session: PendingJoinerPairing = {
      pairingId: claimRes.pairingId,
      serverUrl: cleanUrl,
      code: params.code,
      lookupId,
      expiresAt: claimRes.expiresAt,
      sasCode,
      initiatorEPubJwk: claimRes.ePubA,
      initiatorPubSignJwk: claimRes.pubSignA,
    };

    this.#pendingJoinSession = {
      session,
      ephemeralPrivateKey: eph.privateKey,
      ephemeralPublicJwk: eph.publicJwk,
    };
    this.#status = 'waiting_for_device';
    await this.#emitStatus(state);
    return { ...session };
  }

  async pollJoinerPairingResult(): Promise<'pending' | 'approved'> {
    const active = this.#pendingJoinSession;
    if (!active) {
      throw new Error('No pending pairing claim on this device.');
    }
    const state = await this.#store.getState();
    if (!state?.identitySignPrivateKey) {
      throw new Error('Sync identity keys are unavailable.');
    }

    const transport = this.#createTransport(active.session.serverUrl);
    const res = await transport.pairResult(
      { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey },
      active.session.pairingId
    );

    if (res.status === 'pending') {
      return 'pending';
    }

    const wrapKey = await derivePairingWrapKey({
      ephemeralPrivateKey: active.ephemeralPrivateKey,
      peerEphemeralPubJwk: active.session.initiatorEPubJwk,
      rawCode: active.session.code,
      lookupId: active.session.lookupId,
    });

    const syncKey = await unwrapSyncKeyWithKey({
      bundle: res.wrappedBundle,
      wrapKey,
      expectedPurpose: 'pair_wrap',
      expectedContextId: active.session.pairingId,
      expectedFromDeviceId: res.initiatorDeviceId,
      expectedToDeviceId: state.deviceId,
      expectedKeyEpoch: res.keyEpoch,
    });

    const nextState: SyncStateRecord = {
      ...state,
      enabled: true,
      serverUrl: active.session.serverUrl,
      groupId: res.groupId,
      syncKey,
      keyEpoch: res.keyEpoch,
      lastError: undefined,
    };
    await this.#store.saveState(nextState);
    await this.#store.putDevice({
      deviceId: nextState.deviceId,
      name: nextState.deviceName,
      identitySignPubJwk: nextState.identitySignPublicJwk!,
      identityEcdhPubJwk: nextState.identityEcdhPublicJwk!,
      pairedAt: this.#now(),
      isCurrentDevice: true,
    });
    await this.#store.putDevice({
      deviceId: res.initiatorDeviceId,
      name: 'Paired Device',
      identitySignPubJwk: res.initiatorPubSignJwk,
      identityEcdhPubJwk: active.session.initiatorEPubJwk, // updated when encrypted device_meta arrives
      pairedAt: this.#now(),
      isCurrentDevice: false,
    });

    // Clear ephemeral pairing keys & code from memory immediately
    this.#pendingJoinSession = null;

    // Announce own encrypted device_meta (name + long-term ECDH key) and pull initial sync
    await this.enqueueDeviceMeta(nextState);
    await this.#emitStatus(nextState);
    await this.syncNow();
    return 'approved';
  }

  // --- Device Revocation & Epoch Rotation ---

  async revokeDevice(targetDeviceId: string): Promise<{ newKeyEpoch: number }> {
    const state = await this.#store.getState();
    if (
      !state?.enabled ||
      !state.serverUrl ||
      !state.groupId ||
      !state.syncKey ||
      !state.identitySignPrivateKey
    ) {
      throw new Error('Sync must be active and paired to revoke a device.');
    }

    const transport = this.#createTransport(state.serverUrl);
    const auth = {
      deviceId: state.deviceId,
      signPrivateKey: state.identitySignPrivateKey,
    };

    // 1. Server immediately blocks target device (403) and drops its pending deliveries
    await transport.revokeDevice(auth, targetDeviceId);

    const devices = await this.#store.getAllDevices();
    const target = devices.find((d) => d.deviceId === targetDeviceId);
    if (target) {
      await this.#store.putDevice({ ...target, revokedAt: this.#now() });
    }

    const remainingPeers = devices.filter(
      (d) => !d.revokedAt && d.deviceId !== targetDeviceId && d.deviceId !== state.deviceId
    );

    const oldEpoch = state.keyEpoch;
    const newEpoch = oldEpoch + 1;
    const oldSyncKey = state.syncKey;
    const newSyncKey = await generateSyncGroupKey();

    // 2. Wrap newSyncKey pairwise for every remaining trusted peer using local identityEcdhPubJwk
    if (remainingPeers.length > 0) {
      const bundles: Record<string, unknown> = {};
      for (const peer of remainingPeers) {
        bundles[peer.deviceId] = await wrapSyncKeyForEpochRotation({
          newSyncKey,
          peerIdentityEcdhPubJwk: peer.identityEcdhPubJwk,
          fromDeviceId: state.deviceId,
          toDeviceId: peer.deviceId,
          newKeyEpoch: newEpoch,
        });
      }

      const hlc = createHlcGenerator(state.deviceId, state.lastHlc).tick(this.#now());
      const rotPayload: SyncOperationPayload = {
        opId: `op-rot-${crypto.randomUUID()}`,
        senderDeviceId: state.deviceId,
        deviceSeq: state.nextSeq,
        hlc,
        entityType: 'key_rotation',
        entityId: `epoch-${newEpoch}`,
        action: 'upsert',
        data: { newKeyEpoch: newEpoch, bundles },
      };
      const rotPacket = await encryptSyncPayload({
        payload: rotPayload,
        syncKey: oldSyncKey,
        groupId: state.groupId,
        keyEpoch: oldEpoch,
      });
      await transport.pushPackets(auth, [rotPacket]);

      const nextStateBump: SyncStateRecord = {
        ...state,
        nextSeq: state.nextSeq + 1,
        lastHlc: hlc,
      };
      await this.#store.saveState(nextStateBump);
    }

    // 3. Coordinate strictly monotonic epoch advance on relay
    await transport.advanceEpoch(auth, newEpoch);

    const latestState = (await this.#store.getState()) ?? state;
    const prevKeys: Record<number, CryptoKey> = {
      ...(latestState.previousSyncKeys ?? {}),
      [oldEpoch]: oldSyncKey,
    };
    const rotatedState: SyncStateRecord = {
      ...latestState,
      keyEpoch: newEpoch,
      syncKey: newSyncKey,
      previousSyncKeys: prevKeys,
      lastError: undefined,
    };
    await this.#store.saveState(rotatedState);
    await this.#emitStatus(rotatedState);
    return { newKeyEpoch: newEpoch };
  }

  async unlinkLocalDevice(): Promise<void> {
    this.#pendingInitSession = null;
    this.#pendingJoinSession = null;
    await this.#store.clearSyncData();
    removePrefJournalEntriesById(
      readPrefJournal(this.#storage).map((e) => e.id),
      this.#storage
    );
    this.#status = 'disabled';
    await this.#emitStatus();
  }

  async resolveConflict(
    conflictId: string,
    choice: 'keep_local' | 'use_remote' | 'merged',
    mergedText?: string
  ): Promise<void> {
    const conflicts = await this.#store.getConflicts();
    const conflict = conflicts.find((c) => c.conflictId === conflictId);
    if (!conflict) return;

    const chosenText =
      choice === 'keep_local'
        ? conflict.localText
        : choice === 'use_remote'
          ? conflict.remoteText
          : mergedText ?? conflict.localText;

    const snapshot = await this.#store.getLibrarySnapshot();
    if (conflict.entityType === 'book_notes') {
      const book = snapshot.books.find(
        (b) => b.contentSha256?.toLowerCase() === conflict.bookSha256.toLowerCase()
      );
      if (book) {
        await this.#store.runAtomicRemoteTx([], async (_snap, writes) => {
          await writes.putBook({ ...book, personalNotes: chosenText });
        });
        const op = createBookNotesSyncOp(book, chosenText);
        if (op) {
          op.data = { ...op.data, isConflictResolution: true };
          await this.#store.enqueueLocalOps([op], this.#now());
        }
      }
    } else if (conflict.entityType === 'highlight_note') {
      const hlId = conflict.entityKey.replace(/^highlight_note:/, '');
      const hl = snapshot.highlights.find((h) => h.id === hlId);
      const book = hl ? snapshot.books.find((b) => b.id === hl.bookId) : undefined;
      if (hl) {
        const updated: Highlight = { ...hl, note: chosenText, updatedAt: this.#now() };
        await this.#store.runAtomicRemoteTx([], async (_snap, writes) => {
          await writes.putHighlight(updated);
        });
        const op = createHighlightUpsertSyncOp(updated, book);
        if (op) {
          op.data = { ...op.data, isConflictResolution: true };
          await this.#store.enqueueLocalOps([op], this.#now());
        }
      }
    }

    await this.#store.putConflict({ ...conflict, resolved: true });
    await this.#onRemoteLibraryChanged();
    await this.#emitStatus();
  }

  // --- Core Sync Cycle (drain journal -> pull -> push -> ACK after commit) ---

  async syncNow(): Promise<SyncResultSummary> {
    if (this.#activeSyncPromise) {
      this.#syncRequestedAgain = true;
      return this.#activeSyncPromise;
    }

    const runner = async (): Promise<SyncResultSummary> => {
      const summary: SyncResultSummary = {
        pushed: 0,
        pulled: 0,
        acked: 0,
        applied: 0,
        skippedDuplicates: 0,
        conflictsCreated: 0,
        retentionGapTriggered: false,
      };

      try {
        const state0 = await this.#store.getState();
        if (!state0?.enabled || !state0.serverUrl || !state0.groupId || !state0.syncKey) {
          this.#activeSyncPromise = null;
          await this.#emitStatus(state0);
          return summary;
        }

        await this.drainPrefJournal();

        if (!this.#isOnline()) {
          this.#status = 'offline_pending';
          this.#activeSyncPromise = null;
          await this.#emitStatus(state0);
          return summary;
        }

        this.#status = 'synchronizing';
        await this.#emitStatus(state0);

        // Pull first so any key_rotation packets advance local epoch before pushing
        await this.#pullLoop(summary);
        const pushRes = await this.#pushLoop(summary);
        if (pushRes.sawStaleEpoch) {
          // Pull again to pick up key_rotation, then retry push once under new epoch
          await this.#pullLoop(summary);
          await this.#pushLoop(summary);
        }

        const latest = await this.#store.getState();
        if (latest) {
          const updated: SyncStateRecord = {
            ...latest,
            lastSyncedAt: this.#now(),
            lastError: undefined,
          };
          await this.#store.saveState(updated);
          this.#status = 'synced';
          this.#activeSyncPromise = null;
          await this.#emitStatus(updated);
        }
      } catch (err) {
        this.#activeSyncPromise = null;
        const latest = await this.#store.getState();
        if (err instanceof RelayHttpError && err.code === 'device_revoked' && latest) {
          const disabledState: SyncStateRecord = {
            ...latest,
            enabled: false,
            lastError: 'This device was revoked from the sync group.',
          };
          await this.#store.saveState(disabledState);
          this.#status = 'error';
          await this.#emitStatus(disabledState);
          throw err;
        }
        if (latest) {
          const errState: SyncStateRecord = {
            ...latest,
            lastError: err instanceof Error ? err.message : 'Sync failed.',
          };
          await this.#store.saveState(errState);
          this.#status = this.#isOnline() ? 'error' : 'offline_pending';
          await this.#emitStatus(errState);
        }
        throw err;
      } finally {
        this.#activeSyncPromise = null;
      }

      return summary;
    };

    this.#activeSyncPromise = runner();
    try {
      const result = await this.#activeSyncPromise;
      if (this.#syncRequestedAgain) {
        this.#syncRequestedAgain = false;
        return this.syncNow();
      }
      return result;
    } catch (err) {
      this.#syncRequestedAgain = false;
      throw err;
    }
  }

  async #pushLoop(summary: SyncResultSummary): Promise<{ sawStaleEpoch: boolean }> {
    let sawStaleEpoch = false;
    const now = this.#now();

    while (true) {
      const state = await this.#store.getState();
      if (
        !state?.enabled ||
        !state.serverUrl ||
        !state.groupId ||
        !state.syncKey ||
        !state.identitySignPrivateKey
      ) {
        break;
      }

      const allPending = await this.#store.getPendingOutbox();
      const ready = allPending.filter((item) => item.nextRetryAt <= now);
      if (ready.length === 0) break;

      const batch = ready.slice(0, PUSH_BATCH_SIZE);
      const packets: EncryptedSyncPacket[] = [];
      const validBatch = [];

      for (const item of batch) {
        try {
          if (item.payload.data) {
            assertNoForbiddenSyncData(item.payload.data, item.entityType);
          }
          const pkt = await encryptSyncPayload({
            payload: item.payload,
            syncKey: state.syncKey,
            groupId: state.groupId,
            keyEpoch: state.keyEpoch,
          });
          packets.push(pkt);
          validBatch.push(item);
        } catch (err) {
          await this.#store.markOutboxStatus(
            item.opId,
            'failed',
            err instanceof Error ? err.message : 'Unable to encrypt sync operation.'
          );
        }
      }

      if (packets.length === 0) break;

      const transport = this.#createTransport(state.serverUrl);
      try {
        const res = await transport.pushPackets(
          { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey },
          packets
        );

        for (const opId of res.acceptedOpIds) {
          await this.#store.deleteOutboxItem(opId);
          summary.pushed += 1;
        }
        for (const rejected of res.rejectedOpIds) {
          if (rejected.reason === 'stale_key_epoch') {
            sawStaleEpoch = true;
            await this.#store.updateOutboxRetry(
              rejected.opId,
              0,
              now,
              'Waiting for updated group encryption key.'
            );
          } else {
            await this.#store.markOutboxStatus(
              rejected.opId,
              'failed',
              `Relay rejected packet: ${rejected.reason}`
            );
          }
        }
      } catch (err) {
        if (err instanceof RelayHttpError && err.isRetryable) {
          for (const item of validBatch) {
            const nextAttempts = item.attempts + 1;
            const retryAt = now + computeBackoffMs(nextAttempts, err.retryAfterSec);
            await this.#store.updateOutboxRetry(
              item.opId,
              nextAttempts,
              retryAt,
              err.message
            );
          }
        }
        throw err;
      }

      if (ready.length <= PUSH_BATCH_SIZE) break;
    }

    return { sawStaleEpoch };
  }

  async #pullLoop(summary: SyncResultSummary): Promise<void> {
    let pages = 0;

    while (pages < MAX_PULL_PAGES_PER_CYCLE) {
      pages += 1;
      const state = await this.#store.getState();
      if (
        !state?.enabled ||
        !state.serverUrl ||
        !state.groupId ||
        !state.syncKey ||
        !state.identitySignPrivateKey
      ) {
        break;
      }

      const transport = this.#createTransport(state.serverUrl);
      const auth = {
        deviceId: state.deviceId,
        signPrivateKey: state.identitySignPrivateKey,
      };
      const pullRes = await transport.pullPackets(auth, 50);

      if (pullRes.retentionGap) {
        summary.retentionGapTriggered = true;
        await this.#store.enqueueLocalOps(
          [
            {
              entityType: 'snapshot_request',
              entityId: `snap-${this.#now()}-${state.deviceId}`,
              action: 'upsert',
              data: { requestedBy: state.deviceId, requestedAt: this.#now() },
            },
          ],
          this.#now()
        );
        // Push snapshot_request immediately before clearing retentionGap flag
        await this.#pushLoop(summary);
        await transport.ackPackets(auth, [], true);
      }

      if (pullRes.packets.length === 0) break;
      summary.pulled += pullRes.packets.length;

      // Sort so `key_rotation` packets are decrypted & applied before newer epoch packets
      const orderedPackets = [...pullRes.packets].sort((a, b) => a.keyEpoch - b.keyEpoch);
      const decryptedBatch: Array<{
        packet: EncryptedSyncPacket;
        payload: SyncOperationPayload;
      }> = [];
      const ackableIds: string[] = [];
      let workingState = state;
      let libraryChanged = false;
      let settingsChanged = false;
      let nextSettings = this.#getSettings();
      let snapshotRequestedByPeer = false;

      // First pass: decrypt key_rotation & ordinary packets (updating epoch in-memory as rotations arrive)
      const deferredPackets: EncryptedSyncPacket[] = [];
      for (const pkt of orderedPackets) {
        const key = getKeyForEpoch(workingState, pkt.keyEpoch);
        if (!key) {
          deferredPackets.push(pkt);
          continue;
        }
        try {
          const payload = await decryptSyncPayload({
            packet: pkt,
            syncKey: key,
            expectedGroupId: workingState.groupId!,
          });
          if (payload.entityType === 'key_rotation' && payload.action === 'upsert') {
            const rotated = await this.#tryApplyKeyRotation(workingState, payload);
            if (rotated) {
              workingState = rotated;
              summary.rotatedToEpoch = rotated.keyEpoch;
            }
            ackableIds.push(pkt.packetId);
            decryptedBatch.push({ packet: pkt, payload });
          } else {
            decryptedBatch.push({ packet: pkt, payload });
          }
        } catch {
          // Undecryptable/tampered packets are skipped safely without corrupting local state.
        }
      }

      // Retry any packets that arrived encrypted under the newly unwrapped epoch in the same batch
      for (const pkt of deferredPackets) {
        const key = getKeyForEpoch(workingState, pkt.keyEpoch);
        if (!key) continue; // Keep un-ACKed on server until key_rotation arrives
        try {
          const payload = await decryptSyncPayload({
            packet: pkt,
            syncKey: key,
            expectedGroupId: workingState.groupId!,
          });
          decryptedBatch.push({ packet: pkt, payload });
        } catch {
          // Leave un-ACKed / ignored on decrypt failure
        }
      }

      if (decryptedBatch.length > 0) {
        const opIds = decryptedBatch.map((entry) => entry.payload.opId);
        const txResult = await this.#store.runAtomicRemoteTx(
          opIds,
          async (snapshot, writes) => {
            const nextState: SyncStateRecord = {
              ...snapshot.state,
              syncKey: workingState.syncKey,
              keyEpoch: workingState.keyEpoch,
              previousSyncKeys: workingState.previousSyncKeys,
              entityHlcs: normalizeEntityHlcs(snapshot.state.entityHlcs),
            };
            const entityHlcs: SyncEntityHlcIndex = nextState.entityHlcs!;
            const hlcGen = createHlcGenerator(nextState.deviceId, nextState.lastHlc);

            const bookBySha = new Map<string, BookRecord>();
            for (const b of snapshot.books) {
              if (b.contentSha256) bookBySha.set(b.contentSha256.toLowerCase(), b);
            }
            const bookmarksByBook = new Map<string, Bookmark[]>();
            for (const bm of snapshot.bookmarks) {
              const list = bookmarksByBook.get(bm.bookId) ?? [];
              list.push(bm);
              bookmarksByBook.set(bm.bookId, list);
            }
            const highlightsByBook = new Map<string, Highlight[]>();
            for (const hl of snapshot.highlights) {
              const list = highlightsByBook.get(hl.bookId) ?? [];
              list.push(hl);
              highlightsByBook.set(hl.bookId, list);
            }
            const sessionsByBook = new Map<string, ReadingSession[]>();
            for (const ses of snapshot.sessions) {
              const list = sessionsByBook.get(ses.bookId) ?? [];
              list.push(ses);
              sessionsByBook.set(ses.bookId, list);
            }
            const pendingBySha = new Map<string, SyncPendingBookRecord>();
            for (const pb of snapshot.pendingBooks) {
              pendingBySha.set(pb.sha256.toLowerCase(), pb);
            }
            const tombstones = new Map<string, SyncTombstoneRecord>();
            for (const tb of snapshot.tombstones) {
              tombstones.set(tb.key, tb);
            }
            const devicesById = new Map<string, PairedDeviceRecord>();
            for (const dev of snapshot.devices) {
              devicesById.set(dev.deviceId, dev);
            }

            let appliedCount = 0;
            let dupCount = 0;
            let conflictsCount = 0;
            let localLibraryDirty = false;
            let localSettingsDirty = false;
            let workingSettings = this.#getSettings();
            let peerAskedSnapshot = false;
            const now = this.#now();

            for (const { packet, payload } of decryptedBatch) {
              if (!ackableIds.includes(packet.packetId)) {
                ackableIds.push(packet.packetId);
              }
              if (snapshot.appliedOpIds.has(payload.opId)) {
                dupCount += 1;
                continue;
              }
              snapshot.appliedOpIds.add(payload.opId);
              hlcGen.receive(payload.hlc, now);

              const senderName = devicesById.get(payload.senderDeviceId)?.name;

              if (payload.entityType === 'key_rotation') {
                appliedCount += 1;
              } else if (payload.entityType === 'snapshot_request') {
                if (payload.senderDeviceId !== nextState.deviceId) {
                  peerAskedSnapshot = true;
                }
                appliedCount += 1;
              } else if (payload.entityType === 'device_meta' && payload.data) {
                const applyDeviceEntry = async (
                  entry: {
                    deviceId?: unknown;
                    name?: unknown;
                    identitySignPubJwk?: unknown;
                    identityEcdhPubJwk?: unknown;
                  },
                  isSelfAnnouncement: boolean
                ) => {
                  const devId = String(entry.deviceId ?? '');
                  if (!devId || devId === nextState.deviceId) return;
                  const existing = devicesById.get(devId);
                  // Prevent a peer's roster broadcast from poisoning already-known peer keys.
                  if (!isSelfAnnouncement && existing) return;
                  const signJwk =
                    (entry.identitySignPubJwk as JsonWebKey | undefined) ??
                    existing?.identitySignPubJwk;
                  const ecdhJwk =
                    (entry.identityEcdhPubJwk as JsonWebKey | undefined) ??
                    existing?.identityEcdhPubJwk;
                  if (!signJwk || !ecdhJwk || existing?.revokedAt) return;
                  const updatedDev: PairedDeviceRecord = {
                    deviceId: devId,
                    name:
                      typeof entry.name === 'string' && entry.name.trim()
                        ? entry.name.trim().slice(0, 64)
                        : existing?.name ?? 'Paired Device',
                    identitySignPubJwk: existing?.identitySignPubJwk ?? signJwk,
                    identityEcdhPubJwk: ecdhJwk,
                    pairedAt: existing?.pairedAt ?? now,
                    lastSeenAt: now,
                    isCurrentDevice: false,
                  };
                  devicesById.set(devId, updatedDev);
                  await writes.putDevice(updatedDev);
                };

                // Lock self-announcements strictly to authenticated payload.senderDeviceId.
                await applyDeviceEntry(
                  {
                    deviceId: payload.senderDeviceId,
                    name: payload.data.name,
                    identitySignPubJwk: payload.data.identitySignPubJwk,
                    identityEcdhPubJwk: payload.data.identityEcdhPubJwk,
                  },
                  true
                );

                const senderTrusted = devicesById.get(payload.senderDeviceId);
                if (
                  senderTrusted &&
                  !senderTrusted.revokedAt &&
                  Array.isArray(payload.data.roster)
                ) {
                  for (const peer of payload.data.roster) {
                    if (peer && typeof peer === 'object') {
                      await applyDeviceEntry(peer as Record<string, unknown>, false);
                    }
                  }
                }
                appliedCount += 1;
              } else if (payload.entityType === 'preference' && payload.data) {
                const fieldKey = String(payload.data.fieldKey ?? payload.entityId);
                const decision = mergePreferenceField({
                  fieldKey,
                  localHlc: entityHlcs.prefs[fieldKey],
                  remoteHlc: payload.hlc,
                });
                if (decision === 'apply') {
                  workingSettings = applySyncablePrefField(
                    workingSettings,
                    fieldKey,
                    payload.data.value
                  );
                  entityHlcs.prefs[fieldKey] = payload.hlc;
                  localSettingsDirty = true;
                }
                appliedCount += 1;
              } else if (payload.entityType === 'highlight_style') {
                const styleId = payload.entityId;
                const tb = tombstones.get(buildTombstoneKey('highlight_style', styleId));
                const styleRes = mergeHighlightStyle({
                  styles: workingSettings.highlightStyles,
                  styleHlcMap: entityHlcs.styles,
                  incoming: payload.data?.style as HighlightStyle | undefined,
                  styleId,
                  action: payload.action,
                  incomingHlc: payload.hlc,
                  tombstone: tb,
                });
                if (styleRes.applied) {
                  workingSettings = {
                    ...workingSettings,
                    highlightStyles: styleRes.styles,
                  };
                  entityHlcs.styles = styleRes.styleHlcMap;
                  localSettingsDirty = true;
                  if (payload.action === 'delete') {
                    const nextTb: SyncTombstoneRecord = {
                      key: buildTombstoneKey('highlight_style', styleId),
                      entityType: 'highlight_style',
                      entityId: styleId,
                      deletedHlc: payload.hlc,
                      deletedAt: now,
                      deletedByDeviceId: payload.senderDeviceId,
                    };
                    tombstones.set(nextTb.key, nextTb);
                    await writes.putTombstone(nextTb);
                  }
                }
                appliedCount += 1;
              } else if (payload.bookSha256) {
                const sha = payload.bookSha256.toLowerCase();
                const localBook = bookBySha.get(sha);

                if (payload.entityType === 'book_meta') {
                  if (payload.action === 'delete') {
                    // Metadata tombstone ONLY — NEVER delete local bookFiles or local BookRecord!
                    const tb: SyncTombstoneRecord = {
                      key: buildTombstoneKey('book_meta', sha),
                      entityType: 'book_meta',
                      entityId: sha,
                      bookSha256: sha,
                      deletedHlc: payload.hlc,
                      deletedAt: now,
                      deletedByDeviceId: payload.senderDeviceId,
                    };
                    tombstones.set(tb.key, tb);
                    await writes.putTombstone(tb);
                    const pb = pendingBySha.get(sha);
                    if (pb) {
                      const nextPb: SyncPendingBookRecord = {
                        ...pb,
                        libraryRemoved: true,
                        updatedHlc: payload.hlc,
                      };
                      pendingBySha.set(sha, nextPb);
                      await writes.putPendingBook(nextPb);
                    }
                    appliedCount += 1;
                  } else if (payload.data) {
                    const remoteMeta = payload.data as Partial<BookRecord>;
                    if (localBook) {
                      const res = mergeBookMeta({
                        local: localBook,
                        localHlc: entityHlcs.bookMeta[sha],
                        remote: remoteMeta,
                        remoteHlc: payload.hlc,
                      });
                      if (res.applied) {
                        bookBySha.set(sha, res.book);
                        entityHlcs.bookMeta[sha] = res.hlc;
                        await writes.putBook(res.book);
                        localLibraryDirty = true;
                      }
                    } else {
                      const pb =
                        pendingBySha.get(sha) ??
                        makeEmptyPendingBook(
                          sha,
                          remoteMeta.format === 'txt' ? 'txt' : 'epub',
                          payload.hlc,
                          now
                        );
                      const metaTomb = tombstones.get(buildTombstoneKey('book_meta', sha));
                      const stillRemoved =
                        metaTomb && compareHlc(payload.hlc, metaTomb.deletedHlc) <= 0;
                      if (
                        !stillRemoved &&
                        (!pb.metaHlc || compareHlc(payload.hlc, pb.metaHlc) > 0)
                      ) {
                        const updatedPb: SyncPendingBookRecord = {
                          ...pb,
                          format: remoteMeta.format === 'txt' ? 'txt' : pb.format,
                          title:
                            typeof remoteMeta.title === 'string' && remoteMeta.title.trim()
                              ? remoteMeta.title.trim()
                              : pb.title,
                          subtitle: remoteMeta.subtitle ?? pb.subtitle,
                          author:
                            typeof remoteMeta.author === 'string' && remoteMeta.author.trim()
                              ? remoteMeta.author.trim()
                              : pb.author,
                          description:
                            typeof remoteMeta.description === 'string'
                              ? remoteMeta.description.slice(0, SYNC_MAX_DESCRIPTION_CHARS)
                              : pb.description,
                          categories: Array.isArray(remoteMeta.categories)
                            ? remoteMeta.categories
                            : pb.categories,
                          language: remoteMeta.language ?? pb.language,
                          publisher: remoteMeta.publisher ?? pb.publisher,
                          fileSize:
                            typeof remoteMeta.fileSize === 'number'
                              ? remoteMeta.fileSize
                              : pb.fileSize,
                          pageCount: remoteMeta.pageCount ?? pb.pageCount,
                          chapterCount: remoteMeta.chapterCount ?? pb.chapterCount,
                          estimatedMinutes:
                            remoteMeta.estimatedMinutes ?? pb.estimatedMinutes,
                          status: remoteMeta.status ?? pb.status,
                          isFavorite:
                            remoteMeta.isFavorite !== undefined
                              ? remoteMeta.isFavorite
                              : pb.isFavorite,
                          addedAt: remoteMeta.addedAt ?? pb.addedAt,
                          lastOpenedAt:
                            remoteMeta.lastOpenedAt !== undefined
                              ? Math.max(pb.lastOpenedAt ?? 0, remoteMeta.lastOpenedAt)
                              : pb.lastOpenedAt,
                          completedAt: remoteMeta.completedAt ?? pb.completedAt,
                          metaHlc: payload.hlc,
                          updatedHlc: payload.hlc,
                          libraryRemoved: false,
                        };
                        pendingBySha.set(sha, updatedPb);
                        await writes.putPendingBook(updatedPb);
                      }
                    }
                    appliedCount += 1;
                  }
                } else if (payload.entityType === 'book_progress' && payload.data) {
                  const remoteLoc = payload.data.location as BookLocation | undefined;
                  const remoteFmt =
                    payload.data.format === 'txt' ? 'txt' : localBook?.format ?? 'epub';
                  if (remoteLoc) {
                    if (localBook) {
                      const res = mergeBookProgress({
                        local: localBook.progress,
                        localHlc: entityHlcs.bookProgress[sha],
                        localStatus: localBook.status,
                        localCompletedAt: localBook.completedAt,
                        remote: remoteLoc,
                        remoteHlc: payload.hlc,
                        format: localBook.format,
                      });
                      if (res.applied) {
                        const updated: BookRecord = {
                          ...localBook,
                          progress: res.progress,
                          status: res.status,
                          completedAt: res.completedAt,
                        };
                        bookBySha.set(sha, updated);
                        entityHlcs.bookProgress[sha] = res.hlc;
                        await writes.putBook(updated);
                        localLibraryDirty = true;
                      }
                    } else {
                      const pb =
                        pendingBySha.get(sha) ??
                        makeEmptyPendingBook(sha, remoteFmt, payload.hlc, now);
                      const res = mergeBookProgress({
                        local: pb.progress,
                        localHlc: pb.progressHlc,
                        localStatus: pb.status,
                        localCompletedAt: pb.completedAt,
                        remote: remoteLoc,
                        remoteHlc: payload.hlc,
                        format: pb.format,
                      });
                      if (res.applied) {
                        const nextPb: SyncPendingBookRecord = {
                          ...pb,
                          progress: res.progress,
                          status: res.status,
                          completedAt: res.completedAt,
                          progressHlc: res.hlc,
                          updatedHlc: payload.hlc,
                        };
                        pendingBySha.set(sha, nextPb);
                        await writes.putPendingBook(nextPb);
                      }
                    }
                  }
                  appliedCount += 1;
                } else if (payload.entityType === 'book_notes' && payload.data) {
                  const remoteNotes = String(payload.data.personalNotes ?? '');
                  const isResolution = payload.data.isConflictResolution === true;
                  if (localBook) {
                    const localNotesHlc = entityHlcs.bookNotes[sha];
                    const noteRes =
                      isResolution &&
                      (!localNotesHlc || compareHlc(payload.hlc, localNotesHlc) > 0)
                        ? { text: remoteNotes, hlc: payload.hlc, conflict: undefined }
                        : mergeConcurrentText({
                            entityType: 'book_notes',
                            entityKey: `book_notes:${sha}`,
                            bookSha256: sha,
                            localText: localBook.personalNotes ?? '',
                            localHlc: localNotesHlc,
                            remoteText: remoteNotes,
                            remoteHlc: payload.hlc,
                            remoteBaseHlc: payload.baseHlc,
                            remoteDeviceId: payload.senderDeviceId,
                            remoteDeviceName: senderName,
                            now,
                          });
                    const updated: BookRecord = {
                      ...localBook,
                      personalNotes: noteRes.text,
                    };
                    bookBySha.set(sha, updated);
                    entityHlcs.bookNotes[sha] = noteRes.hlc;
                    await writes.putBook(updated);
                    if (noteRes.conflict) {
                      conflictsCount += 1;
                      await writes.putConflict(noteRes.conflict);
                    }
                    localLibraryDirty = true;
                  } else {
                    const pb =
                      pendingBySha.get(sha) ??
                      makeEmptyPendingBook(sha, 'epub', payload.hlc, now);
                    const noteRes = mergeConcurrentText({
                      entityType: 'book_notes',
                      entityKey: `book_notes:${sha}`,
                      bookSha256: sha,
                      localText: pb.personalNotes ?? '',
                      localHlc: pb.notesHlc,
                      remoteText: remoteNotes,
                      remoteHlc: payload.hlc,
                      remoteBaseHlc: payload.baseHlc,
                      remoteDeviceId: payload.senderDeviceId,
                      remoteDeviceName: senderName,
                      now,
                    });
                    const nextPb: SyncPendingBookRecord = {
                      ...pb,
                      personalNotes: noteRes.text,
                      notesHlc: noteRes.hlc,
                      updatedHlc: payload.hlc,
                    };
                    pendingBySha.set(sha, nextPb);
                    await writes.putPendingBook(nextPb);
                    if (noteRes.conflict) {
                      conflictsCount += 1;
                      await writes.putConflict(noteRes.conflict);
                    }
                  }
                  appliedCount += 1;
                } else if (payload.entityType === 'bookmark') {
                  const tbKey = buildTombstoneKey('bookmark', payload.entityId);
                  if (payload.action === 'delete') {
                    const tb: SyncTombstoneRecord = {
                      key: tbKey,
                      entityType: 'bookmark',
                      entityId: payload.entityId,
                      bookSha256: sha,
                      deletedHlc: payload.hlc,
                      deletedAt: now,
                      deletedByDeviceId: payload.senderDeviceId,
                    };
                    tombstones.set(tbKey, tb);
                    await writes.putTombstone(tb);
                    if (localBook) {
                      await writes.deleteBookmark(payload.entityId);
                      const list = (bookmarksByBook.get(localBook.id) ?? []).filter(
                        (bm) => bm.id !== payload.entityId
                      );
                      bookmarksByBook.set(localBook.id, list);
                      localLibraryDirty = true;
                    } else {
                      const pb = pendingBySha.get(sha);
                      if (pb) {
                        const nextPb: SyncPendingBookRecord = {
                          ...pb,
                          bookmarks: pb.bookmarks.filter((bm) => bm.id !== payload.entityId),
                          updatedHlc: payload.hlc,
                        };
                        pendingBySha.set(sha, nextPb);
                        await writes.putPendingBook(nextPb);
                      }
                    }
                  } else if (payload.data) {
                    const incomingBm: Bookmark = {
                      id: String(payload.data.id ?? payload.entityId),
                      bookId: localBook?.id ?? sha,
                      title: String(payload.data.title ?? 'Bookmark'),
                      location: payload.data.location as BookLocation,
                      createdAt: Number(payload.data.createdAt ?? now),
                    };
                    if (localBook) {
                      const existing = bookmarksByBook.get(localBook.id) ?? [];
                      const res = mergeBookmark({
                        existing,
                        localBookId: localBook.id,
                        format: localBook.format,
                        incoming: incomingBm,
                        incomingHlc: payload.hlc,
                        tombstone: tombstones.get(tbKey),
                      });
                      if (res.action === 'insert' && res.bookmark) {
                        bookmarksByBook.set(localBook.id, [res.bookmark, ...existing]);
                        await writes.putBookmark(res.bookmark);
                        localLibraryDirty = true;
                      }
                    } else {
                      const pb =
                        pendingBySha.get(sha) ??
                        makeEmptyPendingBook(sha, 'epub', payload.hlc, now);
                      const res = mergeBookmark({
                        existing: pb.bookmarks,
                        localBookId: sha,
                        format: pb.format,
                        incoming: incomingBm,
                        incomingHlc: payload.hlc,
                        tombstone: tombstones.get(tbKey),
                      });
                      if (res.action === 'insert' && res.bookmark) {
                        const nextPb: SyncPendingBookRecord = {
                          ...pb,
                          bookmarks: [res.bookmark, ...pb.bookmarks],
                          updatedHlc: payload.hlc,
                        };
                        pendingBySha.set(sha, nextPb);
                        await writes.putPendingBook(nextPb);
                      }
                    }
                  }
                  appliedCount += 1;
                } else if (payload.entityType === 'highlight') {
                  const tbKey = buildTombstoneKey('highlight', payload.entityId);
                  if (payload.action === 'delete') {
                    const tb: SyncTombstoneRecord = {
                      key: tbKey,
                      entityType: 'highlight',
                      entityId: payload.entityId,
                      bookSha256: sha,
                      deletedHlc: payload.hlc,
                      deletedAt: now,
                      deletedByDeviceId: payload.senderDeviceId,
                    };
                    tombstones.set(tbKey, tb);
                    await writes.putTombstone(tb);
                    delete entityHlcs.highlights[payload.entityId];
                    if (localBook) {
                      await writes.deleteHighlight(payload.entityId);
                      const list = (highlightsByBook.get(localBook.id) ?? []).filter(
                        (h) => h.id !== payload.entityId
                      );
                      highlightsByBook.set(localBook.id, list);
                      localLibraryDirty = true;
                    } else {
                      const pb = pendingBySha.get(sha);
                      if (pb) {
                        const nextPb: SyncPendingBookRecord = {
                          ...pb,
                          highlights: pb.highlights.filter((h) => h.id !== payload.entityId),
                          updatedHlc: payload.hlc,
                        };
                        pendingBySha.set(sha, nextPb);
                        await writes.putPendingBook(nextPb);
                      }
                    }
                  } else if (payload.data) {
                    const incomingHl: Highlight = {
                      id: String(payload.data.id ?? payload.entityId),
                      bookId: localBook?.id ?? sha,
                      quote: String(payload.data.quote ?? ''),
                      note: String(payload.data.note ?? ''),
                      color: (payload.data.color as Highlight['color']) ?? 'amber',
                      ...(payload.data.customColor
                        ? { customColor: String(payload.data.customColor) }
                        : {}),
                      ...(payload.data.styleId
                        ? { styleId: String(payload.data.styleId) }
                        : {}),
                      ...(payload.data.purposeLabel
                        ? { purposeLabel: String(payload.data.purposeLabel) }
                        : {}),
                      createdAt: Number(payload.data.createdAt ?? now),
                      updatedAt: Number(payload.data.updatedAt ?? now),
                      ...(payload.data.cfiRange !== undefined
                        ? { cfiRange: String(payload.data.cfiRange) }
                        : {}),
                      ...(typeof payload.data.chapterIndex === 'number'
                        ? { chapterIndex: payload.data.chapterIndex }
                        : {}),
                      ...(typeof payload.data.startOffset === 'number'
                        ? { startOffset: payload.data.startOffset }
                        : {}),
                      ...(typeof payload.data.endOffset === 'number'
                        ? { endOffset: payload.data.endOffset }
                        : {}),
                      locationLabel: String(payload.data.locationLabel ?? ''),
                      percentage: Number(payload.data.percentage ?? 0),
                    };
                    if (localBook) {
                      const existing = highlightsByBook.get(localBook.id) ?? [];
                      const isHlResolution = payload.data.isConflictResolution === true;
                      const existingHl = existing.find((h) => h.id === incomingHl.id);
                      const existingHlHlc = entityHlcs.highlights[incomingHl.id];
                      const res =
                        isHlResolution &&
                        existingHl &&
                        (!existingHlHlc || compareHlc(payload.hlc, existingHlHlc) > 0)
                          ? {
                              action: 'update' as const,
                              highlight: {
                                ...existingHl,
                                note: incomingHl.note,
                                updatedAt: Math.max(
                                  existingHl.updatedAt,
                                  incomingHl.updatedAt
                                ),
                              },
                              conflict: undefined,
                              hlc: payload.hlc,
                            }
                          : mergeHighlight({
                              existing,
                              localBookId: localBook.id,
                              bookSha256: sha,
                              incoming: incomingHl,
                              incomingHlc: payload.hlc,
                              incomingBaseHlc: payload.baseHlc,
                              existingHlc: existingHlHlc,
                              remoteDeviceId: payload.senderDeviceId,
                              remoteDeviceName: senderName,
                              tombstone: tombstones.get(tbKey),
                              now,
                            });
                      if (
                        (res.action === 'insert' || res.action === 'update') &&
                        res.highlight
                      ) {
                        const updatedList = existing.some((h) => h.id === res.highlight!.id)
                          ? existing.map((h) =>
                              h.id === res.highlight!.id ? res.highlight! : h
                            )
                          : [res.highlight, ...existing];
                        highlightsByBook.set(localBook.id, updatedList);
                        if (res.hlc) entityHlcs.highlights[res.highlight.id] = res.hlc;
                        await writes.putHighlight(res.highlight);
                        localLibraryDirty = true;
                      }
                      if (res.conflict) {
                        conflictsCount += 1;
                        await writes.putConflict(res.conflict);
                      }
                    } else {
                      const pb =
                        pendingBySha.get(sha) ??
                        makeEmptyPendingBook(sha, 'epub', payload.hlc, now);
                      const res = mergeHighlight({
                        existing: pb.highlights,
                        localBookId: sha,
                        bookSha256: sha,
                        incoming: incomingHl,
                        incomingHlc: payload.hlc,
                        incomingBaseHlc: payload.baseHlc,
                        existingHlc: entityHlcs.highlights[incomingHl.id],
                        remoteDeviceId: payload.senderDeviceId,
                        remoteDeviceName: senderName,
                        tombstone: tombstones.get(tbKey),
                        now,
                      });
                      if (
                        (res.action === 'insert' || res.action === 'update') &&
                        res.highlight
                      ) {
                        const updatedList = pb.highlights.some(
                          (h) => h.id === res.highlight!.id
                        )
                          ? pb.highlights.map((h) =>
                              h.id === res.highlight!.id ? res.highlight! : h
                            )
                          : [res.highlight, ...pb.highlights];
                        if (res.hlc) entityHlcs.highlights[res.highlight.id] = res.hlc;
                        const nextPb: SyncPendingBookRecord = {
                          ...pb,
                          highlights: updatedList,
                          updatedHlc: payload.hlc,
                        };
                        pendingBySha.set(sha, nextPb);
                        await writes.putPendingBook(nextPb);
                      }
                      if (res.conflict) {
                        conflictsCount += 1;
                        await writes.putConflict(res.conflict);
                      }
                    }
                  }
                  appliedCount += 1;
                } else if (payload.entityType === 'session' && payload.data) {
                  const rawSes: ReadingSession = {
                    id: String(payload.data.id ?? payload.entityId),
                    bookId: localBook?.id ?? sha,
                    dateKey: String(payload.data.dateKey ?? ''),
                    seconds: Number(payload.data.seconds ?? 0),
                    startedAt: Number(payload.data.startedAt ?? now),
                    endedAt: Number(payload.data.endedAt ?? now),
                    ...(payload.data.isManual ? { isManual: true } : {}),
                  };
                  const tb = tombstones.get(buildTombstoneKey('session', rawSes.id));
                  if (localBook) {
                    const localSesId = resolveLocalSessionIdFromSync(
                      rawSes,
                      localBook.id,
                      sha,
                      nextState.deviceId
                    );
                    const mappedSes: ReadingSession = { ...rawSes, id: localSesId };
                    const existing = sessionsByBook.get(localBook.id) ?? [];
                    const res = mergeReadingSession({
                      existing,
                      localBookId: localBook.id,
                      incoming: mappedSes,
                      incomingHlc: payload.hlc,
                      tombstone: tb,
                    });
                    if (res.action === 'upsert' && res.session) {
                      const updatedList = existing.some((s) => s.id === res.session!.id)
                        ? existing.map((s) =>
                            s.id === res.session!.id ? res.session! : s
                          )
                        : [res.session, ...existing];
                      sessionsByBook.set(localBook.id, updatedList);
                      await writes.putSession(res.session);
                      if (res.addedSeconds > 0) {
                        const updatedBook: BookRecord = {
                          ...localBook,
                          readingSeconds:
                            (localBook.readingSeconds ?? 0) + res.addedSeconds,
                        };
                        bookBySha.set(sha, updatedBook);
                        await writes.putBook(updatedBook);
                      }
                      localLibraryDirty = true;
                    }
                  } else {
                    const pb =
                      pendingBySha.get(sha) ??
                      makeEmptyPendingBook(sha, 'epub', payload.hlc, now);
                    const res = mergeReadingSession({
                      existing: pb.sessions,
                      localBookId: sha,
                      incoming: rawSes,
                      incomingHlc: payload.hlc,
                      tombstone: tb,
                    });
                    if (res.action === 'upsert' && res.session) {
                      const updatedList = pb.sessions.some(
                        (s) => s.id === res.session!.id
                      )
                        ? pb.sessions.map((s) =>
                            s.id === res.session!.id ? res.session! : s
                          )
                        : [res.session, ...pb.sessions];
                      const nextPb: SyncPendingBookRecord = {
                        ...pb,
                        sessions: updatedList,
                        readingSeconds: (pb.readingSeconds ?? 0) + res.addedSeconds,
                        updatedHlc: payload.hlc,
                      };
                      pendingBySha.set(sha, nextPb);
                      await writes.putPendingBook(nextPb);
                    }
                  }
                  appliedCount += 1;
                }
              }

              await writes.putAppliedOp({
                opId: payload.opId,
                senderDeviceId: payload.senderDeviceId,
                deviceSeq: payload.deviceSeq,
                hlc: payload.hlc,
                appliedAt: now,
              });
            }

            nextState.lastHlc = hlcGen.current();
            await writes.putState(nextState);

            return {
              appliedCount,
              dupCount,
              conflictsCount,
              localLibraryDirty,
              localSettingsDirty,
              workingSettings,
              peerAskedSnapshot,
            };
          }
        );

        summary.applied += txResult.appliedCount;
        summary.skippedDuplicates += txResult.dupCount;
        summary.conflictsCreated += txResult.conflictsCount;
        libraryChanged = txResult.localLibraryDirty;
        settingsChanged = txResult.localSettingsDirty;
        nextSettings = txResult.workingSettings;
        snapshotRequestedByPeer = txResult.peerAskedSnapshot;
      }

      if (settingsChanged) {
        this.#onRemoteSettingsApplied(nextSettings);
      }
      if (libraryChanged) {
        await this.#onRemoteLibraryChanged();
      }

      // ACK strictly AFTER local IndexedDB transaction commit succeeded!
      if (ackableIds.length > 0) {
        const ackRes = await transport.ackPackets(auth, ackableIds);
        summary.acked += ackRes.ackedCount;
      }

      if (snapshotRequestedByPeer) {
        await this.enqueueFullLibrarySnapshot();
        await this.#pushLoop(summary);
      }

      if (!pullRes.hasMore) break;
    }
  }

  async #tryApplyKeyRotation(
    state: SyncStateRecord,
    payload: SyncOperationPayload
  ): Promise<SyncStateRecord | null> {
    if (!state.identityEcdhPrivateKey || !payload.data) return null;
    const newKeyEpoch = Number(payload.data.newKeyEpoch);
    const bundles = payload.data.bundles as Record<string, unknown> | undefined;
    if (!Number.isSafeInteger(newKeyEpoch) || newKeyEpoch <= state.keyEpoch || !bundles) {
      return null;
    }
    const myBundle = bundles[state.deviceId];
    if (!myBundle || typeof myBundle !== 'object') return null;

    // Verify sender is a known, non-revoked trusted device
    const devices = await this.#store.getAllDevices();
    const sender = devices.find((d) => d.deviceId === payload.senderDeviceId);
    if (!sender || sender.revokedAt) return null;

    const newSyncKey = await unwrapSyncKeyForEpochRotation({
      bundle: myBundle as Parameters<typeof unwrapSyncKeyForEpochRotation>[0]['bundle'],
      myIdentityEcdhPrivateKey: state.identityEcdhPrivateKey,
      expectedFromDeviceId: payload.senderDeviceId,
      myDeviceId: state.deviceId,
      expectedNewKeyEpoch: newKeyEpoch,
    });

    const prevKeys: Record<number, CryptoKey> = {
      ...(state.previousSyncKeys ?? {}),
      ...(state.syncKey ? { [state.keyEpoch]: state.syncKey } : {}),
    };
    return {
      ...state,
      keyEpoch: newKeyEpoch,
      syncKey: newSyncKey,
      previousSyncKeys: prevKeys,
    };
  }
}
