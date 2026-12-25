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
  PAIRING_PROTOCOL_VERSION,
  SYNC_MAX_DESCRIPTION_CHARS,
  SYNC_MAX_NOTE_BYTES,
  SYNC_MAX_QUOTE_CHARS,
  SYNC_RETENTION_TTL_MS,
  type DeviceRosterEntry,
  type EncryptedSyncPacket,
  type PairedDeviceRecord,
  type PairingRevealA,
  type PairingTranscriptFields,
  type PendingEpochRotationRecord,
  type SyncEntityHlcIndex,
  type SyncOperationPayload,
  type SyncPendingBookRecord,
  type SyncStateRecord,
  type SyncStatus,
  type SyncTombstoneRecord,
  type WrappedKeyBundle,
} from '../types/sync';
import {
  areSameCanonicalPublicP256Jwks,
  canonicalizePairingRevealAMessage,
  canonicalizePairingTranscript,
  computeDeviceRosterDigest,
  computePairingCommitA,
  computePairingCommitB,
  computePairingLookupId,
  computePairingTranscriptHash,
  decryptSyncPayload,
  derivePairingSasCode,
  derivePairingWrapKey,
  encryptSyncPayload,
  generateDeviceIdentityKeys,
  generateEphemeralEcdhKeyPair,
  generatePairingCode,
  generatePairingNonce,
  generateSyncGroupKey,
  normalizeKeyRotationBundles,
  sanitizePublicP256Jwk,
  sha256Hex,
  signCanonicalMessage,
  signDeviceMetaPayload,
  signDeviceRosterPayload,
  signKeyRotationPayload,
  unwrapSyncKeyForEpochRotation,
  unwrapSyncKeyWithKey,
  verifyCanonicalSignature,
  verifyDeviceMetaSignature,
  verifyDeviceRosterSignature,
  verifyKeyRotationSignature,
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
const MAX_RETAINED_PREVIOUS_SYNC_KEYS = 5;
const APPLIED_OPS_PRUNE_AGE_MS = SYNC_RETENTION_TTL_MS * 2; // 60d (2x relay 30d packet TTL)
const APPLIED_OPS_PRUNE_BATCH = 200;
const textEncoder = new TextEncoder();

export interface PendingInitiatorPairing {
  pairingId: string;
  serverUrl: string;
  code: string;
  lookupId: string;
  expiresAt: number;
  status: 'waiting' | 'claimed' | 'approved' | 'expired';
  commitA: string;
  sasCode?: string;
  claimerDeviceId?: string;
  claimerPubSignJwk?: JsonWebKey;
  claimerIdEcdhPubJwk?: JsonWebKey;
  claimerCommitB?: string;
  claimerEPubJwk?: JsonWebKey;
  revealASent?: boolean;
}

export interface PendingJoinerPairing {
  pairingId: string;
  serverUrl: string;
  code: string;
  lookupId: string;
  groupId: string;
  initiatorDeviceId: string;
  expiresAt: number;
  commitA: string;
  commitB: string;
  sasCode?: string;
  initiatorEPubJwk?: JsonWebKey;
  initiatorIdEcdhPubJwk?: JsonWebKey;
  initiatorPubSignJwk: JsonWebKey;
  revealBSent?: boolean;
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
  repairRequired?: boolean;
  repairReason?: string;
  pendingRotationEpoch?: number;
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
  repairRequired?: boolean;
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

function prunePreviousSyncKeys(
  keys: Record<number, CryptoKey> | undefined,
  replacedAt: Record<number, number> | undefined,
  currentEpoch: number,
  nowMs: number
): {
  previousSyncKeys: Record<number, CryptoKey>;
  previousSyncKeyReplacedAt: Record<number, number>;
} {
  const outKeys: Record<number, CryptoKey> = {};
  const outTimes: Record<number, number> = {};
  if (!keys) {
    return { previousSyncKeys: outKeys, previousSyncKeyReplacedAt: outTimes };
  }
  const cutoff = nowMs - SYNC_RETENTION_TTL_MS;
  const kept = Object.keys(keys)
    .map(Number)
    .filter((ep) => Number.isSafeInteger(ep) && ep >= 1 && ep < currentEpoch)
    .filter((ep) => {
      const ts = replacedAt?.[ep];
      return ts === undefined || ts > cutoff;
    })
    .sort((a, b) => b - a)
    .slice(0, MAX_RETAINED_PREVIOUS_SYNC_KEYS);
  for (const ep of kept) {
    outKeys[ep] = keys[ep];
    outTimes[ep] = replacedAt?.[ep] ?? nowMs;
  }
  return { previousSyncKeys: outKeys, previousSyncKeyReplacedAt: outTimes };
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
  #lastPresenceFetchAt = 0;
  #pendingInitSession: {
    session: PendingInitiatorPairing;
    ephemeralPrivateKey: CryptoKey;
    ephemeralPublicJwk: JsonWebKey;
    nonceA: string;
    syncKey: CryptoKey;
    groupId: string;
    keyEpoch: number;
    transcriptHash?: string;
  } | null = null;
  #pendingJoinSession: {
    session: PendingJoinerPairing;
    ephemeralPrivateKey: CryptoKey;
    ephemeralPublicJwk: JsonWebKey;
    nonceB: string;
    transcriptHash?: string;
    verifiedRevealA?: PairingRevealA;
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
    } else if (state.repairRequired) {
      computedStatus = 're_pair_required';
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
      repairRequired: Boolean(state?.repairRequired),
      repairReason: state?.repairReason,
      pendingRotationEpoch: state?.pendingRotation?.newEpoch,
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
    extra?: {
      roster?: DeviceRosterEntry[];
      rosterSig?: string;
      rosterTimestampMs?: number;
      rosterNonce?: string;
    }
  ): Promise<void> {
    if (!state.groupId || !state.identitySignPublicJwk || !state.identityEcdhPublicJwk) return;
    await this.#store.enqueueLocalOps(
      [
        {
          entityType: 'device_meta',
          entityId: state.deviceId,
          action: 'upsert',
          data: {
            deviceMetaVersion: PAIRING_PROTOCOL_VERSION,
            groupId: state.groupId,
            deviceId: state.deviceId,
            name: state.deviceName,
            identitySignPubJwk: state.identitySignPublicJwk,
            identityEcdhPubJwk: state.identityEcdhPublicJwk,
            ...(extra?.roster &&
            extra.rosterSig &&
            extra.rosterTimestampMs !== undefined &&
            extra.rosterNonce
              ? {
                  roster: extra.roster,
                  rosterSig: extra.rosterSig,
                  rosterTimestampMs: extra.rosterTimestampMs,
                  rosterNonce: extra.rosterNonce,
                }
              : {}),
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

  // --- Pairing Lifecycle (v2 commit-before-reveal + authenticated 6-digit SAS) ---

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

    if (state.groupId && !state.syncKey) {
      throw new Error(
        'Existing sync group state is incomplete (missing group key). Unlink this device before starting a new pairing.'
      );
    }

    const groupId = state.groupId ?? `grp-${crypto.randomUUID()}`;
    const syncKey = state.syncKey ?? (await generateSyncGroupKey());
    const code = generatePairingCode();
    const lookupId = await computePairingLookupId(code);
    const eph = await generateEphemeralEcdhKeyPair();
    const nonceA = generatePairingNonce();
    const commitA = await computePairingCommitA({
      groupId,
      initiatorDeviceId: state.deviceId,
      pubSignA: state.identitySignPublicJwk!,
      idEcdhPubA: state.identityEcdhPublicJwk!,
      ePubA: eph.publicJwk,
      nonceA,
    });
    const transport = this.#createTransport(cleanUrl);

    const initRes = await transport.pairInit(
      {
        deviceId: state.deviceId,
        signPrivateKey: state.identitySignPrivateKey!,
      },
      {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId,
        groupId,
        commitA,
        pubSignA: state.identitySignPublicJwk,
        ttlMs: params.ttlMs,
      }
    );

    if (initRes.v !== PAIRING_PROTOCOL_VERSION || initRes.groupId !== groupId) {
      throw new Error('Relay returned an incompatible or mismatched pairing initialization.');
    }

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
      identityEcdhVerified: true,
      identityEcdhSource: 'self',
      pairedAt: this.#now(),
      lastSeenAt: this.#now(),
      isCurrentDevice: true,
    });

    const session: PendingInitiatorPairing = {
      pairingId: initRes.pairingId,
      serverUrl: cleanUrl,
      code,
      lookupId,
      expiresAt: initRes.expiresAt,
      status: 'waiting',
      commitA,
      revealASent: false,
    };

    this.#pendingInitSession = {
      session,
      ephemeralPrivateKey: eph.privateKey,
      ephemeralPublicJwk: eph.publicJwk,
      nonceA,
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
    if (!state?.identitySignPrivateKey || !state.identitySignPublicJwk) {
      throw new Error('Sync identity keys are unavailable.');
    }

    const transport = this.#createTransport(active.session.serverUrl);
    const auth = {
      deviceId: state.deviceId,
      signPrivateKey: state.identitySignPrivateKey,
    };
    const res = await transport.pairStatus(auth, active.session.pairingId);
    if (res.v !== PAIRING_PROTOCOL_VERSION || res.pairingId !== active.session.pairingId) {
      throw new Error('Relay returned an invalid pairing status response.');
    }

    active.session.status = res.status;
    if (res.status === 'claimed' && res.claimerDeviceId && res.pubSignB && res.commitB) {
      const cleanClaimerPubSign = sanitizePublicP256Jwk(res.pubSignB);
      if (!cleanClaimerPubSign) {
        throw new Error('Claimer signing public key is invalid.');
      }
      // Pin claimer identity & commitment strictly on first observation (reject substitution).
      if (
        active.session.claimerDeviceId &&
        active.session.claimerDeviceId !== res.claimerDeviceId
      ) {
        throw new Error('Pairing claimer device ID changed unexpectedly — aborting.');
      }
      if (active.session.claimerCommitB && active.session.claimerCommitB !== res.commitB) {
        throw new Error('Pairing claimer commitment changed unexpectedly — aborting.');
      }
      if (
        active.session.claimerPubSignJwk &&
        !areSameCanonicalPublicP256Jwks(active.session.claimerPubSignJwk, cleanClaimerPubSign)
      ) {
        throw new Error('Pairing claimer identity key changed unexpectedly — aborting.');
      }

      active.session.claimerDeviceId = res.claimerDeviceId;
      active.session.claimerPubSignJwk = cleanClaimerPubSign;
      active.session.claimerCommitB = res.commitB;

      // Step 3: Now that commitB is locked, reveal (ePubA, idEcdhPubA, nonceA, sigA).
      if (!active.session.revealASent) {
        const revealAMsg = canonicalizePairingRevealAMessage({
          pairingId: active.session.pairingId,
          groupId: active.groupId,
          initiatorDeviceId: state.deviceId,
          claimerDeviceId: res.claimerDeviceId,
          pubSignA: state.identitySignPublicJwk,
          pubSignB: cleanClaimerPubSign,
          idEcdhPubA: state.identityEcdhPublicJwk!,
          commitA: active.session.commitA,
          commitB: res.commitB,
          ePubA: active.ephemeralPublicJwk,
          nonceA: active.nonceA,
        });
        const sigA = await signCanonicalMessage({
          privateKey: state.identitySignPrivateKey,
          message: revealAMsg,
        });
        await transport.pairReveal(auth, active.session.pairingId, {
          v: PAIRING_PROTOCOL_VERSION,
          role: 'initiator',
          ePubA: active.ephemeralPublicJwk,
          idEcdhPubA: state.identityEcdhPublicJwk!,
          nonceA: active.nonceA,
          sigA,
        });
        active.session.revealASent = true;
      }

      // Step 5: Once claimer reveals (ePubB, idEcdhPubB, nonceB, sigB), verify commitB + sigB and derive SAS.
      if (res.revealB && !active.session.sasCode) {
        if (res.revealB.v !== PAIRING_PROTOCOL_VERSION) {
          throw new Error('Incompatible claimer reveal version.');
        }
        const cleanClaimerIdEcdh = sanitizePublicP256Jwk(res.revealB.idEcdhPubB);
        if (!cleanClaimerIdEcdh) {
          throw new Error('Claimer long-term ECDH public key is invalid.');
        }
        if (areSameCanonicalPublicP256Jwks(cleanClaimerIdEcdh, res.revealB.ePubB)) {
          throw new Error('Claimer permanent ECDH key must be distinct from the ephemeral pairing key.');
        }
        const expectedCommitB = await computePairingCommitB({
          claimerDeviceId: active.session.claimerDeviceId,
          pubSignB: active.session.claimerPubSignJwk,
          idEcdhPubB: cleanClaimerIdEcdh,
          ePubB: res.revealB.ePubB,
          nonceB: res.revealB.nonceB,
        });
        if (expectedCommitB !== active.session.claimerCommitB) {
          throw new Error('Claimer pairing commitment verification failed — possible tampering.');
        }
        const transcript: PairingTranscriptFields = {
          v: PAIRING_PROTOCOL_VERSION,
          pairingId: active.session.pairingId,
          groupId: active.groupId,
          initiatorDeviceId: state.deviceId,
          claimerDeviceId: active.session.claimerDeviceId,
          pubSignA: state.identitySignPublicJwk,
          pubSignB: active.session.claimerPubSignJwk,
          idEcdhPubA: state.identityEcdhPublicJwk!,
          idEcdhPubB: cleanClaimerIdEcdh,
          commitA: active.session.commitA,
          commitB: active.session.claimerCommitB,
          ePubA: active.ephemeralPublicJwk,
          ePubB: res.revealB.ePubB,
          nonceA: active.nonceA,
          nonceB: res.revealB.nonceB,
        };
        const sigBOk = await verifyCanonicalSignature({
          publicJwk: active.session.claimerPubSignJwk,
          signatureBase64: res.revealB.sigB,
          message: canonicalizePairingTranscript(transcript),
        });
        if (!sigBOk) {
          throw new Error('Claimer pairing transcript signature verification failed.');
        }
        active.transcriptHash = await computePairingTranscriptHash(transcript);
        active.session.sasCode = await derivePairingSasCode({
          ephemeralPrivateKey: active.ephemeralPrivateKey,
          peerEphemeralPubJwk: res.revealB.ePubB,
          transcript,
        });
        active.session.claimerEPubJwk = res.revealB.ePubB;
        active.session.claimerIdEcdhPubJwk = cleanClaimerIdEcdh;
      }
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
      !active.session.claimerIdEcdhPubJwk ||
      !active.session.claimerEPubJwk ||
      !active.session.sasCode ||
      !active.transcriptHash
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
      transcriptHash: active.transcriptHash,
    });

    const wrappedBundle = await wrapSyncKeyWithKey({
      syncKey: active.syncKey,
      wrapKey,
      purpose: 'pair_wrap',
      contextId: active.session.pairingId,
      fromDeviceId: state.deviceId,
      toDeviceId: active.session.claimerDeviceId,
      keyEpoch: active.keyEpoch,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash: active.transcriptHash,
    });

    const existingDevices = await this.#store.getAllDevices();
    const cleanClaimerSign = sanitizePublicP256Jwk(active.session.claimerPubSignJwk);
    const cleanClaimerIdEcdh = sanitizePublicP256Jwk(active.session.claimerIdEcdhPubJwk);
    if (!cleanClaimerSign || !cleanClaimerIdEcdh) {
      throw new Error('Claimer long-term public keys are invalid.');
    }
    const rosterById = new Map<string, DeviceRosterEntry>();
    for (const d of existingDevices) {
      if (d.revokedAt) continue;
      const s = sanitizePublicP256Jwk(d.identitySignPubJwk);
      const e = sanitizePublicP256Jwk(d.identityEcdhPubJwk);
      if (!s || !e) continue;
      rosterById.set(d.deviceId, {
        deviceId: d.deviceId,
        name: d.name,
        identitySignPubJwk: s,
        identityEcdhPubJwk: e,
      });
    }
    // Include newly approved claimer so existing peers learn about it via A's signed roster.
    rosterById.set(active.session.claimerDeviceId, {
      deviceId: active.session.claimerDeviceId,
      name: 'Paired Device',
      identitySignPubJwk: cleanClaimerSign,
      identityEcdhPubJwk: cleanClaimerIdEcdh,
    });
    const roster = Array.from(rosterById.values()).sort((a, b) =>
      a.deviceId.localeCompare(b.deviceId)
    );
    const rosterTimestampMs = this.#now();
    const rosterNonce = `roster-${crypto.randomUUID()}`;
    const rosterSig = await signDeviceRosterPayload({
      privateKey: state.identitySignPrivateKey,
      fields: {
        groupId: active.groupId,
        issuerDeviceId: state.deviceId,
        roster,
        rosterTimestampMs,
        rosterNonce,
      },
    });

    const transport = this.#createTransport(active.session.serverUrl);
    await transport.pairApprove(
      { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey },
      active.session.pairingId,
      {
        v: PAIRING_PROTOCOL_VERSION,
        claimerDeviceId: active.session.claimerDeviceId,
        claimerPubSignJwk: cleanClaimerSign,
        wrappedBundle,
        rosterSig,
      }
    );

    // Pin peer immediately with its pairing-authenticated long-term signing + ECDH public keys.
    await this.#store.putDevice({
      deviceId: active.session.claimerDeviceId,
      name: 'Paired Device',
      identitySignPubJwk: cleanClaimerSign,
      identityEcdhPubJwk: cleanClaimerIdEcdh,
      identityEcdhVerified: true,
      identityEcdhSource: 'pairing_v2',
      pairedAt: this.#now(),
      isCurrentDevice: false,
    });

    // Clear ephemeral pairing keys, nonces & code from memory immediately
    this.#pendingInitSession = null;

    // Push own signed device_meta (+ signed roster incl. new claimer) and initial metadata snapshot
    await this.enqueueDeviceMeta(state, {
      roster,
      rosterSig,
      rosterTimestampMs,
      rosterNonce,
    });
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
    if (state.groupId && state.syncKey) {
      throw new Error(
        'This device is already paired to a sync group. Unlink this device first before joining another group.'
      );
    }
    if (params.deviceName?.trim()) {
      state = { ...state, deviceName: params.deviceName.trim().slice(0, 64) };
      await this.#store.saveState(state);
    }

    const lookupId = await computePairingLookupId(params.code);
    const eph = await generateEphemeralEcdhKeyPair();
    const nonceB = generatePairingNonce();
    const commitB = await computePairingCommitB({
      claimerDeviceId: state.deviceId,
      pubSignB: state.identitySignPublicJwk!,
      idEcdhPubB: state.identityEcdhPublicJwk!,
      ePubB: eph.publicJwk,
      nonceB,
    });
    const transport = this.#createTransport(cleanUrl);

    // Zero plaintext device name and zero ephemeral public key leave device during claim step.
    const claimRes = await transport.pairClaim(
      { deviceId: state.deviceId, signPrivateKey: state.identitySignPrivateKey! },
      {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId,
        commitB,
        pubSignB: state.identitySignPublicJwk!,
      }
    );

    if (claimRes.v !== PAIRING_PROTOCOL_VERSION || !claimRes.commitA || !claimRes.groupId) {
      throw new Error('Relay returned an incompatible or incomplete pairing claim response.');
    }

    const session: PendingJoinerPairing = {
      pairingId: claimRes.pairingId,
      serverUrl: cleanUrl,
      code: params.code,
      lookupId,
      groupId: claimRes.groupId,
      initiatorDeviceId: claimRes.initiatorDeviceId,
      expiresAt: claimRes.expiresAt,
      commitA: claimRes.commitA,
      commitB,
      initiatorPubSignJwk: claimRes.pubSignA,
      revealBSent: false,
    };

    this.#pendingJoinSession = {
      session,
      ephemeralPrivateKey: eph.privateKey,
      ephemeralPublicJwk: eph.publicJwk,
      nonceB,
    };
    this.#status = 'waiting_for_device';
    await this.#emitStatus(state);
    return { ...session };
  }

  async pollJoinerPairingResult(params?: {
    sasConfirmed?: boolean;
  }): Promise<'pending' | 'sas_ready' | 'approved'> {
    const active = this.#pendingJoinSession;
    if (!active) {
      throw new Error('No pending pairing claim on this device.');
    }
    const state = await this.#store.getState();
    if (!state?.identitySignPrivateKey || !state.identitySignPublicJwk) {
      throw new Error('Sync identity keys are unavailable.');
    }

    // Refuse to consume a single-use approval result if SAS is already displayed
    // and the local user has not explicitly confirmed it.
    if (active.session.sasCode && !params?.sasConfirmed) {
      return 'sas_ready';
    }

    const transport = this.#createTransport(active.session.serverUrl);
    const auth = {
      deviceId: state.deviceId,
      signPrivateKey: state.identitySignPrivateKey,
    };
    const res = await transport.pairResult(auth, active.session.pairingId);
    if (res.v !== PAIRING_PROTOCOL_VERSION) {
      throw new Error('Relay returned an incompatible pairing protocol version.');
    }

    const verifyAndRevealFromInitiator = async (revealA: PairingRevealA): Promise<string> => {
      if (revealA.v !== PAIRING_PROTOCOL_VERSION) {
        throw new Error('Incompatible initiator reveal version.');
      }
      const cleanInitiatorIdEcdh = sanitizePublicP256Jwk(revealA.idEcdhPubA);
      if (!cleanInitiatorIdEcdh) {
        throw new Error('Initiator long-term ECDH public key is invalid.');
      }
      if (areSameCanonicalPublicP256Jwks(cleanInitiatorIdEcdh, revealA.ePubA)) {
        throw new Error('Initiator permanent ECDH key must be distinct from the ephemeral pairing key.');
      }
      const computedCommitA = await computePairingCommitA({
        groupId: active.session.groupId,
        initiatorDeviceId: active.session.initiatorDeviceId,
        pubSignA: active.session.initiatorPubSignJwk,
        idEcdhPubA: cleanInitiatorIdEcdh,
        ePubA: revealA.ePubA,
        nonceA: revealA.nonceA,
      });
      if (computedCommitA !== active.session.commitA) {
        throw new Error('Initiator pairing commitment verification failed — possible tampering.');
      }
      const revealAMsg = canonicalizePairingRevealAMessage({
        pairingId: active.session.pairingId,
        groupId: active.session.groupId,
        initiatorDeviceId: active.session.initiatorDeviceId,
        claimerDeviceId: state.deviceId,
        pubSignA: active.session.initiatorPubSignJwk,
        pubSignB: state.identitySignPublicJwk!,
        idEcdhPubA: cleanInitiatorIdEcdh,
        commitA: active.session.commitA,
        commitB: active.session.commitB,
        ePubA: revealA.ePubA,
        nonceA: revealA.nonceA,
      });
      const sigAOk = await verifyCanonicalSignature({
        publicJwk: active.session.initiatorPubSignJwk,
        signatureBase64: revealA.sigA,
        message: revealAMsg,
      });
      if (!sigAOk) {
        throw new Error('Initiator pairing reveal signature verification failed.');
      }

      const transcript: PairingTranscriptFields = {
        v: PAIRING_PROTOCOL_VERSION,
        pairingId: active.session.pairingId,
        groupId: active.session.groupId,
        initiatorDeviceId: active.session.initiatorDeviceId,
        claimerDeviceId: state.deviceId,
        pubSignA: active.session.initiatorPubSignJwk,
        pubSignB: state.identitySignPublicJwk!,
        idEcdhPubA: cleanInitiatorIdEcdh,
        idEcdhPubB: state.identityEcdhPublicJwk!,
        commitA: active.session.commitA,
        commitB: active.session.commitB,
        ePubA: revealA.ePubA,
        ePubB: active.ephemeralPublicJwk,
        nonceA: revealA.nonceA,
        nonceB: active.nonceB,
      };
      const sigB = await signCanonicalMessage({
        privateKey: state.identitySignPrivateKey!,
        message: canonicalizePairingTranscript(transcript),
      });
      await transport.pairReveal(auth, active.session.pairingId, {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'claimer',
        ePubB: active.ephemeralPublicJwk,
        idEcdhPubB: state.identityEcdhPublicJwk!,
        nonceB: active.nonceB,
        sigB,
      });
      active.transcriptHash = await computePairingTranscriptHash(transcript);
      active.verifiedRevealA = {
        ...revealA,
        idEcdhPubA: cleanInitiatorIdEcdh,
      };
      active.session.initiatorEPubJwk = revealA.ePubA;
      active.session.initiatorIdEcdhPubJwk = cleanInitiatorIdEcdh;
      active.session.sasCode = await derivePairingSasCode({
        ephemeralPrivateKey: active.ephemeralPrivateKey,
        peerEphemeralPubJwk: revealA.ePubA,
        transcript,
      });
      active.session.revealBSent = true;
      return active.session.sasCode;
    };

    if (res.status === 'pending') {
      if (res.revealA && !active.session.revealBSent) {
        await verifyAndRevealFromInitiator(res.revealA);
        return 'sas_ready';
      }
      return active.session.sasCode ? 'sas_ready' : 'pending';
    }

    // res.status === 'approved'
    if (state.groupId && state.syncKey) {
      this.#pendingJoinSession = null;
      throw new Error(
        'This device is already paired to a sync group. Unlink this device first before joining another group.'
      );
    }
    if (!params?.sasConfirmed) {
      throw new Error(
        'Please confirm that the 6-digit verification code matches on both devices before joining.'
      );
    }
    if (
      res.groupId !== active.session.groupId ||
      res.initiatorDeviceId !== active.session.initiatorDeviceId ||
      !areSameCanonicalPublicP256Jwks(active.session.initiatorPubSignJwk, res.initiatorPubSignJwk)
    ) {
      throw new Error('Pairing approval identity mismatch — refusing to join group.');
    }
    if (
      res.revealA.v !== PAIRING_PROTOCOL_VERSION ||
      !active.transcriptHash ||
      !active.session.initiatorEPubJwk ||
      !active.session.initiatorIdEcdhPubJwk ||
      !active.verifiedRevealA ||
      active.verifiedRevealA.nonceA !== res.revealA.nonceA ||
      active.verifiedRevealA.sigA !== res.revealA.sigA ||
      !areSameCanonicalPublicP256Jwks(active.verifiedRevealA.ePubA, res.revealA.ePubA) ||
      !areSameCanonicalPublicP256Jwks(active.verifiedRevealA.idEcdhPubA, res.revealA.idEcdhPubA)
    ) {
      throw new Error('Pairing transcript mismatch on approval — refusing to join group.');
    }

    const wrapKey = await derivePairingWrapKey({
      ephemeralPrivateKey: active.ephemeralPrivateKey,
      peerEphemeralPubJwk: active.session.initiatorEPubJwk,
      rawCode: active.session.code,
      lookupId: active.session.lookupId,
      transcriptHash: active.transcriptHash,
    });

    const syncKey = await unwrapSyncKeyWithKey({
      bundle: res.wrappedBundle,
      wrapKey,
      expectedPurpose: 'pair_wrap',
      expectedContextId: active.session.pairingId,
      expectedFromDeviceId: res.initiatorDeviceId,
      expectedToDeviceId: state.deviceId,
      expectedKeyEpoch: res.keyEpoch,
      expectedVersion: PAIRING_PROTOCOL_VERSION,
      expectedTranscriptHash: active.transcriptHash,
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
      identityEcdhVerified: true,
      identityEcdhSource: 'self',
      pairedAt: this.#now(),
      lastSeenAt: this.#now(),
      isCurrentDevice: true,
    });
    const cleanInitiatorSign = sanitizePublicP256Jwk(active.session.initiatorPubSignJwk);
    const cleanInitiatorIdEcdh = sanitizePublicP256Jwk(active.session.initiatorIdEcdhPubJwk);
    if (!cleanInitiatorSign || !cleanInitiatorIdEcdh) {
      throw new Error('Initiator long-term public keys are invalid.');
    }
    await this.#store.putDevice({
      deviceId: res.initiatorDeviceId,
      name: 'Paired Device',
      identitySignPubJwk: cleanInitiatorSign,
      identityEcdhPubJwk: cleanInitiatorIdEcdh,
      identityEcdhVerified: true,
      identityEcdhSource: 'pairing_v2',
      pairedAt: this.#now(),
      isCurrentDevice: false,
    });

    // Clear ephemeral pairing keys, nonces & code from memory immediately
    this.#pendingJoinSession = null;

    // Announce own signed device_meta (friendly name + pinned public key match) and pull initial sync
    await this.enqueueDeviceMeta(nextState);
    await this.#emitStatus(nextState);
    await this.syncNow();
    return 'approved';
  }

  getPendingJoinerPairing(): PendingJoinerPairing | null {
    return this.#pendingJoinSession ? { ...this.#pendingJoinSession.session } : null;
  }

  // --- Device Revocation & Epoch Rotation (with F8 partial-failure recovery & G-1 dual-revoke safety) ---

  async #recoverFromSupersededRotation(serverEpoch: number): Promise<number> {
    const dummySummary: SyncResultSummary = {
      pushed: 0,
      pulled: 0,
      acked: 0,
      applied: 0,
      skippedDuplicates: 0,
      conflictsCreated: 0,
      retentionGapTriggered: false,
    };
    const pullMeta = await this.#pullLoop(dummySummary);
    const afterPull = await this.#store.getState();
    if (!afterPull) return 1;

    const effectiveServerEpoch = Math.max(
      afterPull.lastKnownServerEpoch ?? 0,
      serverEpoch,
      pullMeta.maxServerKeyEpoch
    );
    if (effectiveServerEpoch > afterPull.keyEpoch) {
      const msg = 'Re-pair required to resume sync';
      const repairState: SyncStateRecord = {
        ...afterPull,
        repairRequired: true,
        repairReason: msg,
        repairDetectedAt: afterPull.repairDetectedAt ?? this.#now(),
        lastKnownServerEpoch: effectiveServerEpoch,
        lastError: msg,
      };
      await this.#store.saveState(repairState);
      this.#status = 're_pair_required';
      await this.#emitStatus(repairState);
      return afterPull.keyEpoch;
    }

    const syncedState: SyncStateRecord = {
      ...afterPull,
      ...(pullMeta.sawRetentionGap
        ? {}
        : {
            repairRequired: false,
            repairReason: undefined,
            repairDetectedAt: undefined,
            lastError: undefined,
          }),
      lastKnownServerEpoch: Math.max(effectiveServerEpoch, afterPull.keyEpoch),
    };
    await this.#store.saveState(syncedState);
    await this.#emitStatus(syncedState);
    return syncedState.keyEpoch;
  }

  async #completePendingRotation(
    initialState: SyncStateRecord
  ): Promise<
    | {
        status: 'committed';
        newKeyEpoch: number;
        deferredKeyPeerIds: string[];
      }
    | {
        status: 'superseded';
        serverEpoch: number;
        deferredKeyPeerIds: string[];
      }
  > {
    const pending = initialState.pendingRotation;
    if (
      !pending ||
      !initialState.serverUrl ||
      !initialState.identitySignPrivateKey
    ) {
      throw new Error('No pending key rotation to complete.');
    }

    const transport = this.#createTransport(initialState.serverUrl);
    const auth = {
      deviceId: initialState.deviceId,
      signPrivateKey: initialState.identitySignPrivateKey,
    };

    let currentPending: PendingEpochRotationRecord = { ...pending };

    const discardSupersededRotation = async (serverEpoch: number): Promise<{
      status: 'superseded';
      serverEpoch: number;
      deferredKeyPeerIds: string[];
    }> => {
      const cur = (await this.#store.getState()) ?? initialState;
      const supersededState: SyncStateRecord = {
        ...cur,
        pendingRotation: undefined,
        lastKnownServerEpoch: Math.max(cur.lastKnownServerEpoch ?? 0, serverEpoch),
      };
      await this.#store.saveState(supersededState);
      await this.#emitStatus(supersededState);
      return {
        status: 'superseded',
        serverEpoch,
        deferredKeyPeerIds: currentPending.deferredKeyPeerIds,
      };
    };

    if (!currentPending.pushed && currentPending.rotPacket) {
      try {
        const pushRes = await transport.pushPackets(auth, [currentPending.rotPacket]);
        const accepted =
          currentPending.opId !== undefined &&
          pushRes.acceptedOpIds.includes(currentPending.opId);
        if (!accepted) {
          // G-1: Never treat server epoch >= target epoch as acceptance of THIS packet.
          // If the relay already moved past oldEpoch without accepting our packet, discard
          // this losing pending rotation (keeping revokedAt & never installing newSyncKey)
          // so the caller pulls and authenticates the winning peer's rotation.
          if (pushRes.currentKeyEpoch >= currentPending.newEpoch) {
            return discardSupersededRotation(pushRes.currentKeyEpoch);
          }
          const reason =
            pushRes.rejectedOpIds.find((r) => r.opId === currentPending.opId)?.reason ??
            'unaccepted';
          throw new Error(`Key rotation packet was not accepted by relay (${reason}).`);
        }
        currentPending = { ...currentPending, pushed: true, lastError: undefined };
        const cur = (await this.#store.getState()) ?? initialState;
        await this.#store.saveState({
          ...cur,
          pendingRotation: currentPending,
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Failed to publish key rotation packet.';
        const cur = (await this.#store.getState()) ?? initialState;
        const failedState: SyncStateRecord = {
          ...cur,
          pendingRotation: { ...currentPending, lastError: msg },
          lastError: `Device revoked, pending key rotation to epoch ${currentPending.newEpoch}: ${msg}`,
        };
        await this.#store.saveState(failedState);
        await this.#emitStatus(failedState);
        throw err;
      }
    }

    try {
      // L-new: Ensure a stable, zero-key SHA-256 rotationToken is persisted before
      // calling POST /v1/sync/epoch so lost-response retries verify exact ownership
      // atomically without ever trusting server epoch numbers alone.
      if (!currentPending.rotationToken && initialState.groupId) {
        const tokenInput =
          currentPending.rotPacket && currentPending.opId
            ? `imthereader-epoch-rotation-v1|${initialState.groupId}|${initialState.deviceId}|${currentPending.newEpoch}|${currentPending.opId}|${currentPending.rotPacket.iv}|${currentPending.rotPacket.ciphertext}`
            : `imthereader-epoch-rotation-v1|${initialState.groupId}|${initialState.deviceId}|${currentPending.newEpoch}|packetless|${crypto.randomUUID()}`;
        const rotationToken = await sha256Hex(tokenInput);
        currentPending = { ...currentPending, rotationToken };
        const cur = (await this.#store.getState()) ?? initialState;
        await this.#store.saveState({
          ...cur,
          pendingRotation: currentPending,
        });
      }

      const advRes = await transport.advanceEpoch(
        auth,
        currentPending.newEpoch,
        currentPending.rotationToken
      );
      if (
        (initialState.groupId && advRes.groupId !== initialState.groupId) ||
        advRes.currentKeyEpoch !== currentPending.newEpoch ||
        (advRes.idempotentReplay === true &&
          (!currentPending.rotationToken ||
            advRes.rotationToken !== currentPending.rotationToken)) ||
        (advRes.rotationToken !== undefined &&
          advRes.rotationToken !== currentPending.rotationToken)
      ) {
        throw new Error('Relay returned mismatched epoch advancement confirmation.');
      }
    } catch (err) {
      if (err instanceof RelayHttpError && err.status === 409 && err.code === 'invalid_key_epoch') {
        const devList = await transport.listDevices(auth).catch(() => null);
        if (devList && devList.currentKeyEpoch >= currentPending.newEpoch) {
          // G-1: Do NOT commit currentPending.newSyncKey based solely on server epoch >= newEpoch.
          // Another peer may have won the epoch bump; discard pendingRotation and pull the winner.
          return discardSupersededRotation(devList.currentKeyEpoch);
        }
      }
      const msg =
        err instanceof Error ? err.message : 'Failed to advance relay key epoch.';
      const cur = (await this.#store.getState()) ?? initialState;
      const failedState: SyncStateRecord = {
        ...cur,
        pendingRotation: { ...currentPending, lastError: msg },
        lastError: `Device revoked, pending key rotation to epoch ${currentPending.newEpoch}: ${msg}`,
      };
      await this.#store.saveState(failedState);
      await this.#emitStatus(failedState);
      throw err;
    }

    const latestState = (await this.#store.getState()) ?? initialState;
    const now = this.#now();
    const rawPrevKeys: Record<number, CryptoKey> = {
      ...(latestState.previousSyncKeys ?? {}),
      ...(latestState.syncKey && latestState.keyEpoch === currentPending.oldEpoch
        ? { [currentPending.oldEpoch]: latestState.syncKey }
        : {}),
    };
    const rawReplacedAt: Record<number, number> = {
      ...(latestState.previousSyncKeyReplacedAt ?? {}),
      [currentPending.oldEpoch]: now,
    };
    const pruned = prunePreviousSyncKeys(
      rawPrevKeys,
      rawReplacedAt,
      currentPending.newEpoch,
      now
    );

    const rotatedState: SyncStateRecord = {
      ...latestState,
      keyEpoch: currentPending.newEpoch,
      syncKey: currentPending.newSyncKey,
      previousSyncKeys: pruned.previousSyncKeys,
      previousSyncKeyReplacedAt: pruned.previousSyncKeyReplacedAt,
      pendingRotation: undefined,
      lastKnownServerEpoch: Math.max(
        latestState.lastKnownServerEpoch ?? 0,
        currentPending.newEpoch
      ),
      lastError: undefined,
    };
    await this.#store.saveState(rotatedState);
    await this.#emitStatus(rotatedState);
    return {
      status: 'committed',
      newKeyEpoch: currentPending.newEpoch,
      deferredKeyPeerIds: currentPending.deferredKeyPeerIds,
    };
  }

  async revokeDevice(
    targetDeviceId: string
  ): Promise<{ newKeyEpoch: number; deferredKeyPeerIds: string[] }> {
    let state = await this.#store.getState();
    if (
      !state?.enabled ||
      !state.serverUrl ||
      !state.groupId ||
      !state.syncKey ||
      !state.identitySignPrivateKey
    ) {
      throw new Error('Sync must be active and paired to revoke a device.');
    }

    // F8 + G-1: Complete any interrupted pending rotation before starting a new revocation
    // (or finish this exact target's retry without minting a duplicate rotation packet).
    if (state.pendingRotation) {
      const prevTarget = state.pendingRotation.targetDeviceId;
      const outcome = await this.#completePendingRotation(state);
      if (outcome.status === 'superseded') {
        const currentEpoch = await this.#recoverFromSupersededRotation(outcome.serverEpoch);
        if (prevTarget === targetDeviceId) {
          return { newKeyEpoch: currentEpoch, deferredKeyPeerIds: outcome.deferredKeyPeerIds };
        }
        state = await this.#store.getState();
        if (state?.repairRequired) {
          throw new Error(state.repairReason ?? 'Re-pair required to resume sync');
        }
      } else {
        if (prevTarget === targetDeviceId) {
          return {
            newKeyEpoch: outcome.newKeyEpoch,
            deferredKeyPeerIds: outcome.deferredKeyPeerIds,
          };
        }
        state = await this.#store.getState();
      }
      if (
        !state?.enabled ||
        !state.serverUrl ||
        !state.groupId ||
        !state.syncKey ||
        !state.identitySignPrivateKey
      ) {
        throw new Error('Sync state unavailable after completing pending rotation.');
      }
    }

    const transport = this.#createTransport(state.serverUrl);
    const auth = {
      deviceId: state.deviceId,
      signPrivateKey: state.identitySignPrivateKey,
    };

    // 1. Server immediately blocks target device (403) and drops its pending deliveries
    await transport.revokeDevice(auth, targetDeviceId);

    // Never un-revoke locally once server revocation succeeded (even if step 2 or 3 fails).
    const now = this.#now();
    const devices = await this.#store.getAllDevices();
    const target = devices.find((d) => d.deviceId === targetDeviceId);
    if (target) {
      await this.#store.putDevice({ ...target, revokedAt: now });
    }

    const remainingPeers = devices.filter(
      (d) => !d.revokedAt && d.deviceId !== targetDeviceId && d.deviceId !== state.deviceId
    );

    const oldEpoch = state.keyEpoch;
    const newEpoch = oldEpoch + 1;
    const oldSyncKey = state.syncKey;
    const newSyncKey = await generateSyncGroupKey();

    // 2. Wrap newSyncKey pairwise ONLY for peers whose permanent ECDH identity key
    //    is explicitly verified. Never wrap to an unconfirmed or ephemeral pairing key.
    const deferredKeyPeerIds: string[] = [];
    const bundles: Record<string, WrappedKeyBundle> = {};
    for (const peer of remainingPeers) {
      const cleanPeerEcdh = sanitizePublicP256Jwk(peer.identityEcdhPubJwk);
      const isDistinctFromEphemeral =
        !peer.ephemeralPairingEcdhJwk ||
        !areSameCanonicalPublicP256Jwks(cleanPeerEcdh, peer.ephemeralPairingEcdhJwk);
      if (peer.identityEcdhVerified !== true || !cleanPeerEcdh || !isDistinctFromEphemeral) {
        deferredKeyPeerIds.push(peer.deviceId);
        await this.#store.putDevice({
          ...peer,
          rotationDeferredAtEpoch: newEpoch,
        });
        continue;
      }
      bundles[peer.deviceId] = await wrapSyncKeyForEpochRotation({
        newSyncKey,
        peerIdentityEcdhPubJwk: cleanPeerEcdh,
        fromDeviceId: state.deviceId,
        toDeviceId: peer.deviceId,
        newKeyEpoch: newEpoch,
      });
    }

    let pendingRotation: PendingEpochRotationRecord;
    let nextSeq = state.nextSeq;
    let lastHlc = state.lastHlc;

    if (Object.keys(bundles).length > 0) {
      const opId = `op-rot-${crypto.randomUUID()}`;
      const deviceSeq = state.nextSeq;
      const hlc = createHlcGenerator(state.deviceId, state.lastHlc).tick(now);
      const signature = await signKeyRotationPayload({
        privateKey: state.identitySignPrivateKey,
        fields: {
          groupId: state.groupId,
          senderDeviceId: state.deviceId,
          opId,
          deviceSeq,
          hlc,
          oldKeyEpoch: oldEpoch,
          newKeyEpoch: newEpoch,
          bundles,
        },
      });
      const rotPayload: SyncOperationPayload = {
        opId,
        senderDeviceId: state.deviceId,
        deviceSeq,
        hlc,
        entityType: 'key_rotation',
        entityId: `epoch-${newEpoch}`,
        action: 'upsert',
        data: {
          groupId: state.groupId,
          oldKeyEpoch: oldEpoch,
          newKeyEpoch: newEpoch,
          bundles,
          signature,
        },
      };
      const rotPacket = await encryptSyncPayload({
        payload: rotPayload,
        syncKey: oldSyncKey,
        groupId: state.groupId,
        keyEpoch: oldEpoch,
      });
      const rotationToken = await sha256Hex(
        `imthereader-epoch-rotation-v1|${state.groupId}|${state.deviceId}|${newEpoch}|${opId}|${rotPacket.iv}|${rotPacket.ciphertext}`
      );
      nextSeq = state.nextSeq + 1;
      lastHlc = hlc;
      pendingRotation = {
        targetDeviceId,
        oldEpoch,
        newEpoch,
        opId,
        deviceSeq,
        hlc,
        rotationToken,
        pushed: false,
        rotPacket,
        newSyncKey,
        deferredKeyPeerIds,
        createdAt: now,
      };
    } else {
      const rotationToken = await sha256Hex(
        `imthereader-epoch-rotation-v1|${state.groupId}|${state.deviceId}|${newEpoch}|packetless|${crypto.randomUUID()}`
      );
      pendingRotation = {
        targetDeviceId,
        oldEpoch,
        newEpoch,
        rotationToken,
        pushed: true,
        newSyncKey,
        deferredKeyPeerIds,
        createdAt: now,
      };
    }

    // Persist pendingRotation BEFORE network push/advanceEpoch so partial failures
    // retry the exact same rotation packet & epoch without duplicates or lost state.
    const latestBeforePush = (await this.#store.getState()) ?? state;
    const stateWithPending: SyncStateRecord = {
      ...latestBeforePush,
      nextSeq: Math.max(latestBeforePush.nextSeq, nextSeq),
      lastHlc,
      pendingRotation,
    };
    await this.#store.saveState(stateWithPending);
    const outcome = await this.#completePendingRotation(stateWithPending);
    if (outcome.status === 'superseded') {
      const currentEpoch = await this.#recoverFromSupersededRotation(outcome.serverEpoch);
      return {
        newKeyEpoch: currentEpoch,
        deferredKeyPeerIds: outcome.deferredKeyPeerIds,
      };
    }
    return {
      newKeyEpoch: outcome.newKeyEpoch,
      deferredKeyPeerIds: outcome.deferredKeyPeerIds,
    };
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

  /**
   * Fetches device presence timestamps from the authenticated GET /v1/devices endpoint
   * and merges ONLY monotonic `lastSeenAt` updates for already-known, verified, pinned,
   * non-revoked devices. Never adds unknown devices, never overwrites pinned keys/identity,
   * and never clears local revocation state.
   */
  async refreshDevicePresence(options?: {
    force?: boolean;
    emitStatus?: boolean;
  }): Promise<boolean> {
    if (!this.#isOnline()) return false;
    const now = this.#now();
    if (
      !options?.force &&
      this.#lastPresenceFetchAt > 0 &&
      now - this.#lastPresenceFetchAt < 60_000
    ) {
      return false;
    }

    const state = await this.#store.getState();
    if (
      !state?.enabled ||
      !state.serverUrl ||
      !state.groupId ||
      !state.syncKey ||
      !state.identitySignPrivateKey
    ) {
      return false;
    }

    this.#lastPresenceFetchAt = now;
    try {
      const transport = this.#createTransport(state.serverUrl);
      const auth = {
        deviceId: state.deviceId,
        signPrivateKey: state.identitySignPrivateKey,
      };
      const devList = await transport.listDevices(auth);
      if (devList.groupId !== state.groupId || !Array.isArray(devList.devices)) {
        return false;
      }

      const localDevices = await this.#store.getAllDevices();
      const localById = new Map(localDevices.map((d) => [d.deviceId, d]));
      let updated = false;

      for (const remote of devList.devices) {
        if (
          typeof remote.deviceId !== 'string' ||
          typeof remote.lastSeenAt !== 'number' ||
          !Number.isFinite(remote.lastSeenAt) ||
          remote.lastSeenAt <= 0
        ) {
          continue;
        }
        const existing = localById.get(remote.deviceId);
        // Strictly ignore unknown devices, revoked devices, and unverified entries.
        if (
          !existing ||
          existing.revokedAt ||
          existing.identityEcdhVerified === false
        ) {
          continue;
        }
        const nextLastSeen = Math.max(existing.lastSeenAt ?? 0, remote.lastSeenAt);
        if (nextLastSeen > (existing.lastSeenAt ?? 0)) {
          await this.#store.putDevice({
            ...existing,
            lastSeenAt: nextLastSeen,
          });
          updated = true;
        }
      }

      if (updated && options?.emitStatus !== false) {
        await this.#emitStatus(state);
      }
      return updated;
    } catch {
      // Presence refresh is strictly non-fatal and must never block or fail sync.
      return false;
    }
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

        // F8: Complete any interrupted pending rotation before pulling/pushing ordinary ops.
        if (state0.pendingRotation) {
          await this.#completePendingRotation(state0);
        }

        const enterRepairRequired = async (
          targetEpoch: number,
          msg = 'Re-pair required to resume sync'
        ): Promise<void> => {
          const cur = await this.#store.getState();
          if (!cur) return;
          const repairState: SyncStateRecord = {
            ...cur,
            repairRequired: true,
            repairReason: msg,
            repairDetectedAt: cur.repairDetectedAt ?? this.#now(),
            lastKnownServerEpoch: Math.max(cur.lastKnownServerEpoch ?? 0, targetEpoch),
            lastError: msg,
          };
          await this.#store.saveState(repairState);
          summary.repairRequired = true;
          this.#status = 're_pair_required';
          this.#activeSyncPromise = null;
          await this.#emitStatus(repairState);
        };

        // Pull first so any available key_rotation packets advance local epoch before pushing.
        // Never attempt impossible old-epoch pushes or clear retention_gap_at until confirmed.
        let pullMeta = await this.#pullLoop(summary);
        let latestAfterPull = await this.#store.getState();
        if (!latestAfterPull?.identitySignPrivateKey || !latestAfterPull.serverUrl) {
          this.#activeSyncPromise = null;
          await this.#emitStatus(latestAfterPull);
          return summary;
        }

        const effectiveServerEpoch = Math.max(
          latestAfterPull.lastKnownServerEpoch ?? 0,
          pullMeta.maxServerKeyEpoch
        );

        // If server epoch is strictly ahead of local epoch after exhausting available rotation packets,
        // enter explicit re-pair-required state without clearing retention_gap_at or retrying old pushes.
        if (effectiveServerEpoch > latestAfterPull.keyEpoch) {
          await enterRepairRequired(effectiveServerEpoch);
          return summary;
        }

        // Handle confirmed retention gap ONLY once local epoch matches the server epoch.
        if (pullMeta.sawRetentionGap) {
          const auth = {
            deviceId: latestAfterPull.deviceId,
            signPrivateKey: latestAfterPull.identitySignPrivateKey,
          };
          const transport = this.#createTransport(latestAfterPull.serverUrl);
          const pendingOutbox = await this.#store.getPendingOutbox();
          let snapshotReqOpId = pendingOutbox.find(
            (item) => item.entityType === 'snapshot_request'
          )?.opId;
          if (!snapshotReqOpId) {
            await this.#store.enqueueLocalOps(
              [
                {
                  entityType: 'snapshot_request',
                  entityId: `snap-${this.#now()}-${latestAfterPull.deviceId}`,
                  action: 'upsert',
                  data: {
                    requestedBy: latestAfterPull.deviceId,
                    requestedAt: this.#now(),
                  },
                },
              ],
              this.#now()
            );
            const afterEnqueue = await this.#store.getPendingOutbox();
            snapshotReqOpId = afterEnqueue.find(
              (item) => item.entityType === 'snapshot_request'
            )?.opId;
          }

          const gapPushRes = await this.#pushLoop(summary);
          const stateAfterGapPush = await this.#store.getState();
          const postGapServerEpoch = Math.max(
            stateAfterGapPush?.lastKnownServerEpoch ?? 0,
            gapPushRes.serverKeyEpoch
          );

          if (
            stateAfterGapPush &&
            (gapPushRes.sawStaleEpoch || postGapServerEpoch > stateAfterGapPush.keyEpoch)
          ) {
            pullMeta = await this.#pullLoop(summary);
            const recheck = await this.#store.getState();
            const recheckServerEpoch = Math.max(postGapServerEpoch, pullMeta.maxServerKeyEpoch);
            if (recheck && recheckServerEpoch > recheck.keyEpoch) {
              await enterRepairRequired(recheckServerEpoch);
              return summary;
            }
          }

          const confirmedSnapshotAccepted = Boolean(
            snapshotReqOpId &&
              stateAfterGapPush &&
              gapPushRes.acceptedOpIds.has(snapshotReqOpId) &&
              gapPushRes.serverKeyEpoch === stateAfterGapPush.keyEpoch
          );

          if (confirmedSnapshotAccepted) {
            await transport.ackPackets(auth, [], true);
          } else {
            // Do NOT clear retention_gap_at or repairRequired without explicit server acceptance.
            const cur = await this.#store.getState();
            if (cur?.repairRequired) {
              await enterRepairRequired(Math.max(cur.lastKnownServerEpoch ?? 0, postGapServerEpoch));
              return summary;
            }
            if (cur) {
              const errMsg = 'Retention-gap recovery request was not accepted by the relay.';
              const errState: SyncStateRecord = { ...cur, lastError: errMsg };
              await this.#store.saveState(errState);
              this.#status = 'error';
              this.#activeSyncPromise = null;
              await this.#emitStatus(errState);
            }
            return summary;
          }
        }

        const pushRes = await this.#pushLoop(summary);
        if (pushRes.sawStaleEpoch) {
          // Pull again to pick up a newly pushed key_rotation; enter re-pair-required if still behind.
          const retryPull = await this.#pullLoop(summary);
          const afterRetryPull = await this.#store.getState();
          const retryServerEpoch = Math.max(
            afterRetryPull?.lastKnownServerEpoch ?? 0,
            pushRes.serverKeyEpoch,
            retryPull.maxServerKeyEpoch
          );
          if (afterRetryPull && retryServerEpoch > afterRetryPull.keyEpoch) {
            await enterRepairRequired(retryServerEpoch);
            return summary;
          }
          await this.#pushLoop(summary);
        }

        const latest = await this.#store.getState();
        if (latest) {
          const now = this.#now();
          const pruned = prunePreviousSyncKeys(
            latest.previousSyncKeys,
            latest.previousSyncKeyReplacedAt,
            latest.keyEpoch,
            now
          );
          const updated: SyncStateRecord = {
            ...latest,
            previousSyncKeys: pruned.previousSyncKeys,
            previousSyncKeyReplacedAt: pruned.previousSyncKeyReplacedAt,
            repairRequired: false,
            repairReason: undefined,
            repairDetectedAt: undefined,
            lastKnownServerEpoch: Math.max(
              latest.lastKnownServerEpoch ?? 0,
              effectiveServerEpoch,
              latest.keyEpoch
            ),
            lastSyncedAt: now,
            lastError: undefined,
          };
          await this.#store.saveState(updated);
          // Monotonically advance current device's local lastSeenAt after successful sync.
          const currentDevices = await this.#store.getAllDevices();
          const selfDev = currentDevices.find(
            (d) =>
              d.isCurrentDevice &&
              d.deviceId === updated.deviceId &&
              !d.revokedAt
          );
          if (selfDev) {
            const nextSelfSeen = Math.max(selfDev.lastSeenAt ?? 0, now);
            if (nextSelfSeen > (selfDev.lastSeenAt ?? 0)) {
              await this.#store.putDevice({ ...selfDev, lastSeenAt: nextSelfSeen });
            }
          }
          // Non-fatal server presence refresh for already-known pinned peers.
          await this.refreshDevicePresence({ force: true, emitStatus: false });
          if (this.#store.pruneAppliedOpsBefore) {
            await this.#store
              .pruneAppliedOpsBefore(now - APPLIED_OPS_PRUNE_AGE_MS, APPLIED_OPS_PRUNE_BATCH)
              .catch(() => 0);
          }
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

  async #pushLoop(
    summary: SyncResultSummary
  ): Promise<{
    sawStaleEpoch: boolean;
    acceptedOpIds: Set<string>;
    serverKeyEpoch: number;
  }> {
    let sawStaleEpoch = false;
    const acceptedOpIds = new Set<string>();
    let serverKeyEpoch = 0;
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
          let payloadToEncrypt = item.payload;
          if (
            item.payload.entityType === 'device_meta' &&
            item.payload.action === 'upsert' &&
            item.payload.data &&
            state.identitySignPublicJwk &&
            state.identityEcdhPublicJwk
          ) {
            const rawData = item.payload.data;
            const name =
              typeof rawData.name === 'string' && rawData.name.trim()
                ? rawData.name.trim().slice(0, 64)
                : state.deviceName;
            const cleanSign = sanitizePublicP256Jwk(
              rawData.identitySignPubJwk ?? state.identitySignPublicJwk
            );
            const cleanEcdh = sanitizePublicP256Jwk(
              rawData.identityEcdhPubJwk ?? state.identityEcdhPublicJwk
            );
            if (!cleanSign || !cleanEcdh) {
              throw new Error('Device identity public keys are invalid.');
            }
            let rosterDigest: string | undefined;
            if (
              Array.isArray(rawData.roster) &&
              typeof rawData.rosterSig === 'string' &&
              typeof rawData.rosterTimestampMs === 'number' &&
              typeof rawData.rosterNonce === 'string'
            ) {
              rosterDigest = await computeDeviceRosterDigest({
                groupId: state.groupId,
                issuerDeviceId: state.deviceId,
                roster: rawData.roster as DeviceRosterEntry[],
                rosterTimestampMs: rawData.rosterTimestampMs,
                rosterNonce: rawData.rosterNonce,
                rosterSig: rawData.rosterSig,
              });
            }
            const metaSig = await signDeviceMetaPayload({
              privateKey: state.identitySignPrivateKey,
              fields: {
                groupId: state.groupId,
                senderDeviceId: item.payload.senderDeviceId,
                opId: item.payload.opId,
                deviceSeq: item.payload.deviceSeq,
                hlc: item.payload.hlc,
                name,
                identitySignPubJwk: cleanSign,
                identityEcdhPubJwk: cleanEcdh,
                ...(rosterDigest !== undefined ? { rosterDigest } : {}),
              },
            });
            payloadToEncrypt = {
              ...item.payload,
              data: {
                ...rawData,
                deviceMetaVersion: PAIRING_PROTOCOL_VERSION,
                groupId: state.groupId,
                deviceId: item.payload.senderDeviceId,
                name,
                identitySignPubJwk: cleanSign,
                identityEcdhPubJwk: cleanEcdh,
                metaSig,
              },
            };
          }
          const pkt = await encryptSyncPayload({
            payload: payloadToEncrypt,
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
        serverKeyEpoch = Math.max(serverKeyEpoch, res.currentKeyEpoch);

        for (const opId of res.acceptedOpIds) {
          acceptedOpIds.add(opId);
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

    return { sawStaleEpoch, acceptedOpIds, serverKeyEpoch };
  }

  async #pullLoop(
    summary: SyncResultSummary
  ): Promise<{ sawRetentionGap: boolean; maxServerKeyEpoch: number }> {
    let pages = 0;
    let sawRetentionGap = false;
    let maxServerKeyEpoch = 0;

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
      maxServerKeyEpoch = Math.max(maxServerKeyEpoch, pullRes.currentKeyEpoch);

      if (pullRes.retentionGap) {
        sawRetentionGap = true;
        summary.retentionGapTriggered = true;
      }

      if (pullRes.packets.length === 0) break;
      summary.pulled += pullRes.packets.length;

      // Sort so `key_rotation` packets are decrypted & applied before newer epoch packets
      const ackableIds: string[] = [];
      const decryptedBatch: Array<{
        packet: EncryptedSyncPacket;
        payload: SyncOperationPayload;
      }> = [];
      let workingState = state;
      let libraryChanged = false;
      let settingsChanged = false;
      let nextSettings = this.#getSettings();
      let snapshotRequestedByPeer = false;

      // Decrypt packets in epoch order, retrying deferred packets whenever a valid
      // signed key_rotation unlocks a newer epoch OR a verified signed roster introduces
      // a previously unseen peer in the same batch.
      // Invalid/unverified key_rotation and device_meta packets are NEVER applied,
      // recorded in appliedOpIds, or ACKed.
      let pendingPackets = [...pullRes.packets].sort((a, b) => a.keyEpoch - b.keyEpoch);
      const knownDevicesList = await this.#store.getAllDevices();
      const workingDevices = new Map<string, PairedDeviceRecord>();
      for (const d of knownDevicesList) {
        workingDevices.set(d.deviceId, { ...d });
      }
      const verifiedDeviceMetaByOpId = new Map<
        string,
        {
          senderUpdate?: { name: string; metaHlc: string };
          rosterHlc?: string;
          confirmedPermanentEcdh?: JsonWebKey;
          newRosterPeers: DeviceRosterEntry[];
        }
      >();

      while (pendingPackets.length > 0) {
        const nextDeferred: EncryptedSyncPacket[] = [];
        let rotatedThisPass = false;
        let rosterAddedThisPass = false;

        for (const pkt of pendingPackets) {
          const key = getKeyForEpoch(workingState, pkt.keyEpoch);
          if (!key) {
            nextDeferred.push(pkt);
            continue;
          }
          try {
            const payload = await decryptSyncPayload({
              packet: pkt,
              syncKey: key,
              expectedGroupId: workingState.groupId!,
            });
            if (payload.entityType === 'key_rotation') {
              if (payload.action === 'upsert') {
                const rotated = await this.#tryApplyKeyRotation(workingState, pkt, payload);
                if (rotated) {
                  workingState = rotated;
                  summary.rotatedToEpoch = rotated.keyEpoch;
                  rotatedThisPass = true;
                  ackableIds.push(pkt.packetId);
                  decryptedBatch.push({ packet: pkt, payload });
                } else {
                  // F7: Recover lost ACK for an exact previously-applied, still-trusted rotation
                  // without rolling back epoch or mutating syncKey.
                  const canAckDup = await this.#shouldAckDuplicateKeyRotation(
                    workingState,
                    workingDevices,
                    pkt,
                    payload
                  );
                  if (canAckDup && !ackableIds.includes(pkt.packetId)) {
                    ackableIds.push(pkt.packetId);
                  }
                }
              }
              // F12: Non-upsert key_rotation (e.g. action: 'delete') and invalid rotations
              // fail closed — never applied, never recorded in appliedOpIds, never ACKed.
            } else if (payload.entityType === 'device_meta') {
              const check = await this.#verifyDeviceMetaPacket(
                workingState,
                workingDevices,
                pkt,
                payload
              );
              if (check.status === 'verified') {
                if (check.senderUpdate || check.rosterHlc || check.confirmedPermanentEcdh) {
                  const prev = workingDevices.get(payload.senderDeviceId);
                  if (prev) {
                    workingDevices.set(payload.senderDeviceId, {
                      ...prev,
                      ...(check.senderUpdate
                        ? {
                            name: check.senderUpdate.name,
                            metaHlc: check.senderUpdate.metaHlc,
                          }
                        : {}),
                      ...(check.rosterHlc ? { rosterHlc: check.rosterHlc } : {}),
                      ...(check.confirmedPermanentEcdh
                        ? {
                            identityEcdhPubJwk: check.confirmedPermanentEcdh,
                            identityEcdhVerified: true,
                            identityEcdhSource: 'signed_device_meta',
                          }
                        : {}),
                    });
                  }
                }
                for (const peer of check.newRosterPeers) {
                  if (!workingDevices.has(peer.deviceId)) {
                    workingDevices.set(peer.deviceId, {
                      deviceId: peer.deviceId,
                      name: peer.name,
                      identitySignPubJwk: peer.identitySignPubJwk,
                      identityEcdhPubJwk: peer.identityEcdhPubJwk,
                      identityEcdhVerified: true,
                      identityEcdhSource: 'signed_roster',
                      pairedAt: this.#now(),
                      isCurrentDevice: false,
                    });
                    rosterAddedThisPass = true;
                  }
                }
                verifiedDeviceMetaByOpId.set(payload.opId, {
                  senderUpdate: check.senderUpdate,
                  rosterHlc: check.rosterHlc,
                  confirmedPermanentEcdh: check.confirmedPermanentEcdh,
                  newRosterPeers: check.newRosterPeers,
                });
                decryptedBatch.push({ packet: pkt, payload });
              } else if (check.status === 'defer_unknown_sender') {
                // Might be introduced by a verified roster later in this same batch.
                nextDeferred.push(pkt);
              }
              // 'rejected': fail closed — never apply, record in appliedOpIds, or ACK.
            } else {
              decryptedBatch.push({ packet: pkt, payload });
            }
          } catch {
            // Undecryptable/tampered packets are skipped safely without corrupting local state.
          }
        }

        if ((!rotatedThisPass && !rosterAddedThisPass) || nextDeferred.length === 0) break;
        pendingPackets = nextDeferred;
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
              previousSyncKeyReplacedAt: workingState.previousSyncKeyReplacedAt,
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

              // Monotonically update lastSeenAt for already-known, verified, non-revoked senders
              // on any authenticated decrypted packet (not only device_meta).
              if (payload.entityType !== 'device_meta') {
                const knownSender = devicesById.get(payload.senderDeviceId);
                if (
                  knownSender &&
                  !knownSender.revokedAt &&
                  knownSender.identityEcdhVerified !== false
                ) {
                  const nextSeen = Math.max(knownSender.lastSeenAt ?? 0, now);
                  if (nextSeen > (knownSender.lastSeenAt ?? 0)) {
                    const touchedSender: PairedDeviceRecord = {
                      ...knownSender,
                      lastSeenAt: nextSeen,
                    };
                    devicesById.set(knownSender.deviceId, touchedSender);
                    await writes.putDevice(touchedSender);
                  }
                }
              }

              if (payload.entityType === 'key_rotation') {
                appliedCount += 1;
              } else if (payload.entityType === 'snapshot_request') {
                if (payload.senderDeviceId !== nextState.deviceId) {
                  peerAskedSnapshot = true;
                }
                appliedCount += 1;
              } else if (payload.entityType === 'device_meta') {
                const verified = verifiedDeviceMetaByOpId.get(payload.opId);
                if (!verified) {
                  // Defensive fail-closed guard: unverified device_meta must never mutate syncDevices.
                  continue;
                }
                const existingSender = devicesById.get(payload.senderDeviceId);
                if (existingSender && !existingSender.revokedAt) {
                  const canConfirmPermanentEcdh =
                    Boolean(verified.confirmedPermanentEcdh) &&
                    existingSender.identityEcdhVerified === false;
                  const nextSender: PairedDeviceRecord = {
                    ...existingSender,
                    ...(verified.senderUpdate
                      ? {
                          name: verified.senderUpdate.name,
                          metaHlc: verified.senderUpdate.metaHlc,
                        }
                      : {}),
                    ...(verified.rosterHlc ? { rosterHlc: verified.rosterHlc } : {}),
                    ...(canConfirmPermanentEcdh
                      ? {
                          identityEcdhPubJwk: verified.confirmedPermanentEcdh!,
                          identityEcdhVerified: true,
                          identityEcdhSource: 'signed_device_meta' as const,
                        }
                      : {}),
                    lastSeenAt: Math.max(existingSender.lastSeenAt ?? 0, now),
                  };
                  // Strictly preserve pinned identitySignPubJwk and already-verified identityEcdhPubJwk.
                  devicesById.set(existingSender.deviceId, nextSender);
                  await writes.putDevice(nextSender);
                }
                for (const peer of verified.newRosterPeers) {
                  if (peer.deviceId === nextState.deviceId) continue;
                  if (devicesById.has(peer.deviceId)) continue;
                  const newPeer: PairedDeviceRecord = {
                    deviceId: peer.deviceId,
                    name: peer.name,
                    identitySignPubJwk: peer.identitySignPubJwk,
                    identityEcdhPubJwk: peer.identityEcdhPubJwk,
                    identityEcdhVerified: true,
                    identityEcdhSource: 'signed_roster',
                    pairedAt: now,
                    lastSeenAt: now,
                    isCurrentDevice: false,
                  };
                  devicesById.set(newPeer.deviceId, newPeer);
                  await writes.putDevice(newPeer);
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
                    const noteRes =
                      isResolution &&
                      (!pb.notesHlc || compareHlc(payload.hlc, pb.notesHlc) > 0)
                        ? { text: remoteNotes, hlc: payload.hlc, conflict: undefined }
                        : mergeConcurrentText({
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
                      const isHlResolution = payload.data.isConflictResolution === true;
                      const existingPbHl = pb.highlights.find((h) => h.id === incomingHl.id);
                      const existingPbHlHlc = entityHlcs.highlights[incomingHl.id];
                      const res =
                        isHlResolution &&
                        existingPbHl &&
                        (!existingPbHlHlc || compareHlc(payload.hlc, existingPbHlHlc) > 0)
                          ? {
                              action: 'update' as const,
                              highlight: {
                                ...existingPbHl,
                                note: incomingHl.note,
                                updatedAt: Math.max(
                                  existingPbHl.updatedAt,
                                  incomingHl.updatedAt
                                ),
                              },
                              conflict: undefined,
                              hlc: payload.hlc,
                            }
                          : mergeHighlight({
                              existing: pb.highlights,
                              localBookId: sha,
                              bookSha256: sha,
                              incoming: incomingHl,
                              incomingHlc: payload.hlc,
                              incomingBaseHlc: payload.baseHlc,
                              existingHlc: existingPbHlHlc,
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

    return { sawRetentionGap, maxServerKeyEpoch };
  }

  async #verifyDeviceMetaPacket(
    state: SyncStateRecord,
    knownDevices: Map<string, PairedDeviceRecord>,
    packet: EncryptedSyncPacket,
    payload: SyncOperationPayload
  ): Promise<
    | { status: 'rejected' }
    | { status: 'defer_unknown_sender' }
    | {
        status: 'verified';
        senderUpdate?: { name: string; metaHlc: string };
        rosterHlc?: string;
        confirmedPermanentEcdh?: JsonWebKey;
        newRosterPeers: DeviceRosterEntry[];
      }
  > {
    if (
      !state.groupId ||
      payload.entityType !== 'device_meta' ||
      payload.action !== 'upsert' ||
      !payload.data
    ) {
      return { status: 'rejected' };
    }

    const data = payload.data;
    if (
      data.deviceMetaVersion !== PAIRING_PROTOCOL_VERSION ||
      packet.groupId !== state.groupId ||
      data.groupId !== state.groupId ||
      payload.senderDeviceId !== packet.senderDeviceId ||
      payload.entityId !== payload.senderDeviceId ||
      (data.deviceId !== undefined && data.deviceId !== payload.senderDeviceId)
    ) {
      return { status: 'rejected' };
    }

    // Never self-echo or allow unknown/revoked devices to authenticate themselves.
    if (payload.senderDeviceId === state.deviceId) {
      return { status: 'rejected' };
    }

    const sender = knownDevices.get(payload.senderDeviceId);
    if (!sender) {
      return { status: 'defer_unknown_sender' };
    }
    if (sender.revokedAt || !sender.identitySignPubJwk || !sender.identityEcdhPubJwk) {
      return { status: 'rejected' };
    }

    if (typeof data.name !== 'string' || !data.name.trim()) {
      return { status: 'rejected' };
    }
    const cleanName = data.name.trim().slice(0, 64);

    // Strictly reject any attempt to substitute a known peer's pinned signing key.
    if (!areSameCanonicalPublicP256Jwks(data.identitySignPubJwk, sender.identitySignPubJwk)) {
      return { status: 'rejected' };
    }

    const cleanSenderSign = sanitizePublicP256Jwk(sender.identitySignPubJwk)!;
    const incomingEcdh = sanitizePublicP256Jwk(data.identityEcdhPubJwk);
    if (!incomingEcdh) {
      return { status: 'rejected' };
    }

    // M11 + F1: Once a peer's permanent ECDH key is verified, it is strictly immutable.
    // An unconfirmed peer (`identityEcdhVerified === false`) may register its permanent ECDH
    // key exactly once via a validly ECDSA-signed device_meta, provided it is distinct from
    // any recorded ephemeral pairing ECDH key.
    let confirmedPermanentEcdh: JsonWebKey | undefined;
    let cleanSenderEcdh: JsonWebKey;
    if (sender.identityEcdhVerified === false) {
      if (
        sender.ephemeralPairingEcdhJwk &&
        areSameCanonicalPublicP256Jwks(incomingEcdh, sender.ephemeralPairingEcdhJwk)
      ) {
        return { status: 'rejected' };
      }
      cleanSenderEcdh = incomingEcdh;
      confirmedPermanentEcdh = incomingEcdh;
    } else {
      if (!areSameCanonicalPublicP256Jwks(incomingEcdh, sender.identityEcdhPubJwk)) {
        return { status: 'rejected' };
      }
      cleanSenderEcdh = sanitizePublicP256Jwk(sender.identityEcdhPubJwk)!;
    }

    // Validate and authenticate optional roster payload BEFORE checking metaSig.
    const hasAnyRosterField =
      data.roster !== undefined ||
      data.rosterSig !== undefined ||
      data.rosterTimestampMs !== undefined ||
      data.rosterNonce !== undefined;

    let rosterDigest: string | undefined;
    let rosterHlc: string | undefined;
    const newRosterPeers: DeviceRosterEntry[] = [];

    if (hasAnyRosterField) {
      if (
        !Array.isArray(data.roster) ||
        data.roster.length === 0 ||
        typeof data.rosterSig !== 'string' ||
        typeof data.rosterTimestampMs !== 'number' ||
        !Number.isSafeInteger(data.rosterTimestampMs) ||
        data.rosterTimestampMs <= 0 ||
        typeof data.rosterNonce !== 'string' ||
        data.rosterNonce.length === 0 ||
        data.rosterNonce.length > 128
      ) {
        return { status: 'rejected' };
      }

      const normalizedRoster: DeviceRosterEntry[] = [];
      const seenRosterIds = new Set<string>();
      for (const rawEntry of data.roster) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
          return { status: 'rejected' };
        }
        const entry = rawEntry as Record<string, unknown>;
        if (
          typeof entry.deviceId !== 'string' ||
          entry.deviceId.length < 8 ||
          entry.deviceId.length > 128 ||
          seenRosterIds.has(entry.deviceId) ||
          typeof entry.name !== 'string' ||
          !entry.name.trim()
        ) {
          return { status: 'rejected' };
        }
        const entrySign = sanitizePublicP256Jwk(entry.identitySignPubJwk);
        const entryEcdh = sanitizePublicP256Jwk(entry.identityEcdhPubJwk);
        if (!entrySign || !entryEcdh) {
          return { status: 'rejected' };
        }
        seenRosterIds.add(entry.deviceId);
        normalizedRoster.push({
          deviceId: entry.deviceId,
          name: entry.name.trim().slice(0, 64),
          identitySignPubJwk: entrySign,
          identityEcdhPubJwk: entryEcdh,
        });
      }

      // Reject stale/replayed rosters issued before this device joined or older than last accepted roster from sender.
      if (!seenRosterIds.has(state.deviceId)) {
        return { status: 'rejected' };
      }
      if (sender.rosterHlc && compareHlc(payload.hlc, sender.rosterHlc) <= 0) {
        return { status: 'rejected' };
      }

      // Verify issuer's canonical rosterSig strictly against the locally pinned signing key.
      const rosterSigOk = await verifyDeviceRosterSignature({
        publicJwk: cleanSenderSign,
        signatureBase64: data.rosterSig,
        fields: {
          groupId: state.groupId,
          issuerDeviceId: payload.senderDeviceId,
          roster: normalizedRoster,
          rosterTimestampMs: data.rosterTimestampMs,
          rosterNonce: data.rosterNonce,
        },
      });
      if (!rosterSigOk) {
        return { status: 'rejected' };
      }

      // Fail closed if any roster entry conflicts with local or already-pinned keys.
      for (const entry of normalizedRoster) {
        if (entry.deviceId === state.deviceId) {
          if (
            !areSameCanonicalPublicP256Jwks(entry.identitySignPubJwk, state.identitySignPublicJwk) ||
            !areSameCanonicalPublicP256Jwks(entry.identityEcdhPubJwk, state.identityEcdhPublicJwk)
          ) {
            return { status: 'rejected' };
          }
          continue;
        }
        const existing = knownDevices.get(entry.deviceId);
        if (existing) {
          if (
            !areSameCanonicalPublicP256Jwks(entry.identitySignPubJwk, existing.identitySignPubJwk) ||
            !areSameCanonicalPublicP256Jwks(entry.identityEcdhPubJwk, existing.identityEcdhPubJwk)
          ) {
            return { status: 'rejected' };
          }
          continue;
        }
        newRosterPeers.push(entry);
      }

      rosterDigest = await computeDeviceRosterDigest({
        groupId: state.groupId,
        issuerDeviceId: payload.senderDeviceId,
        roster: normalizedRoster,
        rosterTimestampMs: data.rosterTimestampMs,
        rosterNonce: data.rosterNonce,
        rosterSig: data.rosterSig,
      });
      rosterHlc = payload.hlc;
    }

    // Verify outer device_meta signature strictly against locally pinned sender.identitySignPubJwk.
    const metaSigOk = await verifyDeviceMetaSignature({
      publicJwk: cleanSenderSign,
      signatureBase64: data.metaSig,
      fields: {
        groupId: state.groupId,
        senderDeviceId: payload.senderDeviceId,
        opId: payload.opId,
        deviceSeq: payload.deviceSeq,
        hlc: payload.hlc,
        name: cleanName,
        identitySignPubJwk: cleanSenderSign,
        identityEcdhPubJwk: cleanSenderEcdh,
        ...(rosterDigest !== undefined ? { rosterDigest } : {}),
      },
    });
    if (!metaSigOk) {
      return { status: 'rejected' };
    }

    // Ignore stale self-announcement replays for name rollback while still allowing strictly newer rosters.
    const isFreshMeta = !sender.metaHlc || compareHlc(payload.hlc, sender.metaHlc) > 0;
    return {
      status: 'verified',
      ...(isFreshMeta ? { senderUpdate: { name: cleanName, metaHlc: payload.hlc } } : {}),
      ...(rosterHlc ? { rosterHlc } : {}),
      ...(confirmedPermanentEcdh ? { confirmedPermanentEcdh } : {}),
      newRosterPeers,
    };
  }

  async #tryApplyKeyRotation(
    state: SyncStateRecord,
    packet: EncryptedSyncPacket,
    payload: SyncOperationPayload
  ): Promise<SyncStateRecord | null> {
    if (
      !state.groupId ||
      !state.identityEcdhPrivateKey ||
      payload.entityType !== 'key_rotation' ||
      payload.action !== 'upsert' ||
      !payload.data
    ) {
      return null;
    }

    // Bind envelope and inner payload identities to the local group and reject self-sent rotations.
    if (
      packet.groupId !== state.groupId ||
      payload.data.groupId !== state.groupId ||
      payload.senderDeviceId !== packet.senderDeviceId ||
      payload.senderDeviceId === state.deviceId
    ) {
      return null;
    }

    const oldKeyEpoch = payload.data.oldKeyEpoch;
    const newKeyEpoch = payload.data.newKeyEpoch;
    if (
      typeof oldKeyEpoch !== 'number' ||
      !Number.isSafeInteger(oldKeyEpoch) ||
      oldKeyEpoch !== packet.keyEpoch ||
      typeof newKeyEpoch !== 'number' ||
      !Number.isSafeInteger(newKeyEpoch) ||
      newKeyEpoch <= state.keyEpoch ||
      newKeyEpoch !== oldKeyEpoch + 1 ||
      payload.entityId !== `epoch-${newKeyEpoch}`
    ) {
      return null;
    }

    const bundles = normalizeKeyRotationBundles(payload.data.bundles);
    if (!bundles) return null;
    const myBundle = bundles[state.deviceId];
    if (
      !myBundle ||
      myBundle.purpose !== 'key_rotation' ||
      myBundle.fromDeviceId !== payload.senderDeviceId ||
      myBundle.toDeviceId !== state.deviceId ||
      myBundle.keyEpoch !== newKeyEpoch ||
      myBundle.contextId !== `epoch-${newKeyEpoch}`
    ) {
      return null;
    }

    // Strictly trust only the pinned local identity key of a known, non-revoked peer.
    // Never trust any public key embedded in the rotation packet itself.
    const devices = await this.#store.getAllDevices();
    const sender = devices.find((d) => d.deviceId === payload.senderDeviceId);
    if (!sender || sender.revokedAt || !sender.identitySignPubJwk) {
      return null;
    }

    // Verify sender's ECDSA P-256 signature BEFORE unwrapping or mutating state/epoch.
    const signatureValid = await verifyKeyRotationSignature({
      publicJwk: sender.identitySignPubJwk,
      signatureBase64: payload.data.signature,
      fields: {
        groupId: state.groupId,
        senderDeviceId: payload.senderDeviceId,
        opId: payload.opId,
        deviceSeq: payload.deviceSeq,
        hlc: payload.hlc,
        oldKeyEpoch,
        newKeyEpoch,
        bundles,
      },
    });
    if (!signatureValid) {
      return null;
    }

    let newSyncKey: CryptoKey;
    try {
      newSyncKey = await unwrapSyncKeyForEpochRotation({
        bundle: myBundle,
        myIdentityEcdhPrivateKey: state.identityEcdhPrivateKey,
        expectedFromDeviceId: payload.senderDeviceId,
        myDeviceId: state.deviceId,
        expectedNewKeyEpoch: newKeyEpoch,
      });
    } catch {
      return null;
    }

    const now = this.#now();
    const rawPrevKeys: Record<number, CryptoKey> = {
      ...(state.previousSyncKeys ?? {}),
      ...(state.syncKey ? { [state.keyEpoch]: state.syncKey } : {}),
    };
    const rawReplacedAt: Record<number, number> = {
      ...(state.previousSyncKeyReplacedAt ?? {}),
      [state.keyEpoch]: now,
    };
    const pruned = prunePreviousSyncKeys(rawPrevKeys, rawReplacedAt, newKeyEpoch, now);
    return {
      ...state,
      keyEpoch: newKeyEpoch,
      syncKey: newSyncKey,
      previousSyncKeys: pruned.previousSyncKeys,
      previousSyncKeyReplacedAt: pruned.previousSyncKeyReplacedAt,
    };
  }

  /**
   * F7: Safely allows ACKing a duplicate already-applied `key_rotation` packet
   * (e.g. after a lost ACK response) ONLY after verifying:
   * 1. Exact opId, senderDeviceId, deviceSeq, and hlc match `syncAppliedOps`.
   * 2. Group, epoch (+1, <= current), and entityId match envelope/state.
   * 3. Sender remains known, unrevoked, and pinned locally.
   * 4. ECDSA signature verifies against sender's pinned `identitySignPubJwk`.
   */
  async #shouldAckDuplicateKeyRotation(
    state: SyncStateRecord,
    knownDevices: Map<string, PairedDeviceRecord>,
    packet: EncryptedSyncPacket,
    payload: SyncOperationPayload
  ): Promise<boolean> {
    if (
      !this.#store.getAppliedOp ||
      !state.groupId ||
      payload.entityType !== 'key_rotation' ||
      payload.action !== 'upsert' ||
      !payload.data
    ) {
      return false;
    }
    if (
      packet.groupId !== state.groupId ||
      payload.data.groupId !== state.groupId ||
      payload.senderDeviceId !== packet.senderDeviceId ||
      payload.senderDeviceId === state.deviceId
    ) {
      return false;
    }

    const oldKeyEpoch = payload.data.oldKeyEpoch;
    const newKeyEpoch = payload.data.newKeyEpoch;
    if (
      typeof oldKeyEpoch !== 'number' ||
      !Number.isSafeInteger(oldKeyEpoch) ||
      oldKeyEpoch !== packet.keyEpoch ||
      typeof newKeyEpoch !== 'number' ||
      !Number.isSafeInteger(newKeyEpoch) ||
      newKeyEpoch !== oldKeyEpoch + 1 ||
      newKeyEpoch > state.keyEpoch ||
      payload.entityId !== `epoch-${newKeyEpoch}`
    ) {
      return false;
    }

    const bundles = normalizeKeyRotationBundles(payload.data.bundles);
    if (!bundles) return false;

    const applied = await this.#store.getAppliedOp(payload.opId);
    if (
      !applied ||
      applied.opId !== payload.opId ||
      applied.senderDeviceId !== payload.senderDeviceId ||
      applied.deviceSeq !== payload.deviceSeq ||
      applied.hlc !== payload.hlc
    ) {
      return false;
    }

    const sender = knownDevices.get(payload.senderDeviceId);
    if (!sender || sender.revokedAt || !sender.identitySignPubJwk) {
      return false;
    }

    return verifyKeyRotationSignature({
      publicJwk: sender.identitySignPubJwk,
      signatureBase64: payload.data.signature,
      fields: {
        groupId: state.groupId,
        senderDeviceId: payload.senderDeviceId,
        opId: payload.opId,
        deviceSeq: payload.deviceSeq,
        hlc: payload.hlc,
        oldKeyEpoch,
        newKeyEpoch,
        bundles,
      },
    });
  }
}
