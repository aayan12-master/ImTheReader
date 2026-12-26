import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../../src/storage/preferences';
import type {
  AppSettings,
  BookRecord,
  Bookmark,
  Highlight,
  ReadingSession,
} from '../../src/types';
import type {
  EncryptedSyncPacket,
  PairedDeviceRecord,
  SyncAppliedOpRecord,
  SyncConflictRecord,
  SyncOperationPayload,
  SyncOutboxItem,
  SyncPendingBookRecord,
  SyncStateRecord,
  SyncTombstoneRecord,
  WrappedKeyBundle,
} from '../../src/types/sync';
import {
  bytesToBase64,
  computeDeviceRosterDigest,
  decryptSyncPayload,
  encryptSyncPayload,
  generateDeviceIdentityKeys,
  generateEphemeralEcdhKeyPair,
  generateSyncGroupKey,
  signDeviceMetaPayload,
  signDeviceRosterPayload,
  signKeyRotationPayload,
  unwrapSyncKeyForEpochRotation,
  wrapSyncKeyForEpochRotation,
} from '../../src/sync/crypto';
import { PAIRING_PROTOCOL_VERSION } from '../../src/types/sync';
import { createHlcGenerator } from '../../src/sync/hlc';
import { assertNoForbiddenSyncData, buildTombstoneKey } from '../../src/sync/merge';
import {
  appendPrefJournalEntries,
  diffSyncableSettings,
  readPrefJournal,
  type SyncKeyValueStorage,
} from '../../src/sync/prefJournal';
import type { RemoteSyncWriteOps, SyncStoreDriver } from '../../src/sync/idbSyncDriver';
import {
  SyncEngine,
  createBookDeleteSyncOp,
  createBookNotesSyncOp,
  createBookProgressSyncOp,
  createBookmarkUpsertSyncOp,
  createHighlightDeleteSyncOp,
  createHighlightUpsertSyncOp,
  createSessionSyncOp,
} from '../../src/sync/syncEngine';
import { emptyEntityHlcs, normalizeEntityHlcs, type LocalSyncOpDescriptor } from '../../src/storage/db';
import { runCleanup } from '../src/cleanup.ts';
import { PACKET_RETENTION_TTL_MS, type Env } from '../src/env.ts';
import { handleRelayRequest } from '../src/index.ts';
import { createTestD1, type TestD1Harness } from './d1SqliteAdapter.ts';

const ORIGIN = 'https://imthereader.example.com';
const RELAY_URL = 'https://relay.imthereader.example.com';

function createMemoryStorage(): SyncKeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

interface FakeDeviceNode {
  name: string;
  books: Map<string, BookRecord>;
  bookFiles: Map<string, string>; // sentinel proving local binaries never vanish
  bookmarks: Map<string, Bookmark>;
  highlights: Map<string, Highlight>;
  sessions: Map<string, ReadingSession>;
  devices: Map<string, PairedDeviceRecord>;
  outbox: Map<string, SyncOutboxItem>;
  appliedOps: Map<string, SyncAppliedOpRecord>;
  pendingBooks: Map<string, SyncPendingBookRecord>;
  tombstones: Map<string, SyncTombstoneRecord>;
  conflicts: Map<string, SyncConflictRecord>;
  state?: SyncStateRecord;
  storage: SyncKeyValueStorage;
  settings: AppSettings;
  online: boolean;
  failNextRemoteTx: boolean;
  failNextResolveStage?: 'domain' | 'outbox' | 'conflict';
  engine: SyncEngine;
  driver: SyncStoreDriver;
  attachPendingOnLocalImport: (book: BookRecord, sentinel: string) => BookRecord;
}

function cloneSettings(base: AppSettings): AppSettings {
  return {
    ...base,
    reader: { ...base.reader },
    accessibility: { ...base.accessibility },
    goals: { ...base.goals },
    highlightStyles: base.highlightStyles.map((s) => ({ ...s })),
  };
}

function createFakeDevice(params: {
  name: string;
  fetchImpl: typeof fetch;
  now: () => number;
}): FakeDeviceNode {
  const node: FakeDeviceNode = {
    name: params.name,
    books: new Map(),
    bookFiles: new Map(),
    bookmarks: new Map(),
    highlights: new Map(),
    sessions: new Map(),
    devices: new Map(),
    outbox: new Map(),
    appliedOps: new Map(),
    pendingBooks: new Map(),
    tombstones: new Map(),
    conflicts: new Map(),
    storage: createMemoryStorage(),
    settings: cloneSettings(DEFAULT_APP_SETTINGS),
    online: true,
    failNextRemoteTx: false,
    engine: null as unknown as SyncEngine,
    driver: null as unknown as SyncStoreDriver,
    attachPendingOnLocalImport(book: BookRecord, sentinel: string): BookRecord {
      const sha = book.contentSha256?.toLowerCase();
      const pending = sha ? node.pendingBooks.get(sha) : undefined;
      let merged = { ...book };
      if (pending && pending.format === book.format) {
        const addedSec = pending.sessions.reduce((sum, s) => sum + s.seconds, 0);
        merged = {
          ...book,
          title: pending.title || book.title,
          author: pending.author || book.author,
          status: pending.status,
          isFavorite: pending.isFavorite,
          personalNotes: pending.personalNotes,
          progress: pending.progress,
          readingSeconds: Math.max(pending.readingSeconds, addedSec),
          id: book.id,
          contentSha256: book.contentSha256,
          coverDataUrl: book.coverDataUrl,
        };
        for (const bm of pending.bookmarks) {
          if (!node.tombstones.has(buildTombstoneKey('bookmark', bm.id))) {
            node.bookmarks.set(bm.id, { ...bm, bookId: merged.id });
          }
        }
        for (const hl of pending.highlights) {
          if (!node.tombstones.has(buildTombstoneKey('highlight', hl.id))) {
            node.highlights.set(hl.id, { ...hl, bookId: merged.id });
          }
        }
        for (const ses of pending.sessions) {
          if (!node.tombstones.has(buildTombstoneKey('session', ses.id))) {
            node.sessions.set(ses.id, { ...ses, bookId: merged.id });
          }
        }
        if (node.state && sha) {
          const entityHlcs = normalizeEntityHlcs(node.state.entityHlcs);
          if (pending.metaHlc) entityHlcs.bookMeta[sha] = pending.metaHlc;
          if (pending.progressHlc) entityHlcs.bookProgress[sha] = pending.progressHlc;
          if (pending.notesHlc) entityHlcs.bookNotes[sha] = pending.notesHlc;
          node.state = { ...node.state, entityHlcs };
        }
        node.pendingBooks.delete(sha!);
      }
      node.books.set(merged.id, merged);
      node.bookFiles.set(merged.id, sentinel);
      return merged;
    },
  };

  const driver: SyncStoreDriver = {
    getState: async () => (node.state ? { ...node.state } : undefined),
    saveState: async (s) => {
      node.state = { ...s };
    },
    getAllDevices: async () => Array.from(node.devices.values()),
    putDevice: async (d) => {
      node.devices.set(d.deviceId, { ...d });
    },
    getPendingOutbox: async () =>
      Array.from(node.outbox.values())
        .filter((i) => i.status === 'pending')
        .sort((a, b) => a.deviceSeq - b.deviceSeq),
    getAllOutbox: async () => Array.from(node.outbox.values()),
    markOutboxStatus: async (opId, status, lastError) => {
      const existing = node.outbox.get(opId);
      if (existing) {
        node.outbox.set(opId, { ...existing, status, ...(lastError ? { lastError } : {}) });
      }
    },
    updateOutboxRetry: async (opId, attempts, nextRetryAt, lastError) => {
      const existing = node.outbox.get(opId);
      if (existing) {
        node.outbox.set(opId, {
          ...existing,
          status: 'pending',
          attempts,
          nextRetryAt,
          lastError,
        });
      }
    },
    deleteOutboxItem: async (opId) => {
      node.outbox.delete(opId);
    },
    resetStuckInFlight: async () => {
      for (const [k, v] of node.outbox.entries()) {
        if (v.status === 'in_flight') node.outbox.set(k, { ...v, status: 'pending' });
      }
    },
    enqueueLocalOps: async (ops: LocalSyncOpDescriptor[], ts = params.now()) => {
      if (!node.state?.enabled || !node.state.groupId || !node.state.syncKey) {
        return false;
      }
      const hlcGen = createHlcGenerator(node.state.deviceId, node.state.lastHlc);
      const entityHlcs = normalizeEntityHlcs(node.state.entityHlcs);
      let nextSeq = node.state.nextSeq;

      for (const op of ops) {
        if (op.data) assertNoForbiddenSyncData(op.data);
        let baseHlc: string | undefined;
        if (op.includeBaseHlc === 'book_notes' && op.bookSha256) {
          baseHlc = entityHlcs.bookNotes[op.bookSha256];
        } else if (op.includeBaseHlc === 'highlight_note') {
          baseHlc = entityHlcs.highlights[op.entityId];
        }
        const hlc = hlcGen.tick(ts);
        const opId = `op-${crypto.randomUUID()}`;
        const deviceSeq = nextSeq++;

        if (op.coalesceProgress && op.entityType === 'book_progress' && op.bookSha256) {
          for (const [k, old] of node.outbox.entries()) {
            if (
              old.status === 'pending' &&
              old.entityType === 'book_progress' &&
              old.bookSha256 === op.bookSha256
            ) {
              node.outbox.delete(k);
            }
          }
        }

        const item: SyncOutboxItem = {
          opId,
          deviceSeq,
          entityType: op.entityType,
          entityId: op.entityId,
          ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
          action: op.action,
          hlc,
          ...(baseHlc ? { baseHlc } : {}),
          payload: {
            opId,
            senderDeviceId: node.state.deviceId,
            deviceSeq,
            hlc,
            ...(baseHlc ? { baseHlc } : {}),
            entityType: op.entityType,
            entityId: op.entityId,
            ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
            action: op.action,
            ...(op.data !== undefined ? { data: op.data } : {}),
          },
          createdAt: ts,
          attempts: 0,
          nextRetryAt: ts,
          status: 'pending',
        };
        node.outbox.set(opId, item);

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
          const tb: SyncTombstoneRecord = {
            key: buildTombstoneKey(op.entityType, op.entityId),
            entityType: op.entityType,
            entityId: op.entityId,
            bookSha256: op.bookSha256?.toLowerCase(),
            deletedHlc: hlc,
            deletedAt: ts,
            deletedByDeviceId: node.state.deviceId,
          };
          node.tombstones.set(tb.key, tb);
        }
      }

      node.state = {
        ...node.state,
        nextSeq,
        lastHlc: hlcGen.current(),
        entityHlcs,
      };
      return true;
    },
    getPendingBooks: async () => Array.from(node.pendingBooks.values()),
    getConflicts: async () => Array.from(node.conflicts.values()),
    putConflict: async (c) => {
      node.conflicts.set(c.conflictId, c);
    },
    resolveConflictAtomically: async ({ conflictId, now, chooseText, buildOp }) => {
      const conflict = node.conflicts.get(conflictId);
      if (!conflict) return false;
      const chosenText = chooseText({ ...conflict });
      const staged: Array<() => void> = [];
      let book: BookRecord | undefined;
      let highlight: Highlight | undefined;
      let updatedHighlight: Highlight | undefined;

      if (conflict.entityType === 'book_notes') {
        book = Array.from(node.books.values()).find(
          (b) => b.contentSha256?.toLowerCase() === conflict.bookSha256.toLowerCase()
        );
        if (book) {
          if (node.failNextResolveStage === 'domain') {
            node.failNextResolveStage = undefined;
            throw new Error('Simulated domain write failure during conflict resolution');
          }
          const nextBook = { ...book, personalNotes: chosenText };
          staged.push(() => {
            node.books.set(nextBook.id, nextBook);
          });
        }
      } else if (conflict.entityType === 'highlight_note') {
        const hlId = conflict.entityKey.replace(/^highlight_note:/, '');
        highlight = node.highlights.get(hlId);
        if (highlight) {
          book = node.books.get(highlight.bookId);
          updatedHighlight = { ...highlight, note: chosenText, updatedAt: now };
          if (node.failNextResolveStage === 'domain') {
            node.failNextResolveStage = undefined;
            throw new Error('Simulated domain write failure during conflict resolution');
          }
          const nextHl = { ...updatedHighlight };
          staged.push(() => {
            node.highlights.set(nextHl.id, nextHl);
          });
        }
      }

      const op = buildOp({ conflict, chosenText, book, highlight, updatedHighlight });
      if (op) {
        if (node.failNextResolveStage === 'outbox') {
          node.failNextResolveStage = undefined;
          throw new Error('Simulated outbox enqueue failure during conflict resolution');
        }
        if (node.state?.enabled && node.state.groupId && node.state.syncKey) {
          if (op.data) assertNoForbiddenSyncData(op.data);
          const hlcGen = createHlcGenerator(node.state.deviceId, node.state.lastHlc);
          const entityHlcs = normalizeEntityHlcs(node.state.entityHlcs);
          let nextSeq = node.state.nextSeq;
          let baseHlc: string | undefined;
          if (op.includeBaseHlc === 'book_notes' && op.bookSha256) {
            baseHlc = entityHlcs.bookNotes[op.bookSha256];
          } else if (op.includeBaseHlc === 'highlight_note') {
            baseHlc = entityHlcs.highlights[op.entityId];
          }
          const hlc = hlcGen.tick(now);
          const opId = `op-${crypto.randomUUID()}`;
          const deviceSeq = nextSeq++;
          const item: SyncOutboxItem = {
            opId,
            deviceSeq,
            entityType: op.entityType,
            entityId: op.entityId,
            ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
            action: op.action,
            hlc,
            ...(baseHlc ? { baseHlc } : {}),
            payload: {
              opId,
              senderDeviceId: node.state.deviceId,
              deviceSeq,
              hlc,
              ...(baseHlc ? { baseHlc } : {}),
              entityType: op.entityType,
              entityId: op.entityId,
              ...(op.bookSha256 ? { bookSha256: op.bookSha256.toLowerCase() } : {}),
              action: op.action,
              ...(op.data !== undefined ? { data: op.data } : {}),
            },
            createdAt: now,
            attempts: 0,
            nextRetryAt: now,
            status: 'pending',
          };
          if (op.action === 'upsert') {
            if (op.entityType === 'book_notes' && op.bookSha256) {
              entityHlcs.bookNotes[op.bookSha256.toLowerCase()] = hlc;
            } else if (op.entityType === 'highlight') {
              entityHlcs.highlights[op.entityId] = hlc;
            }
          }
          const nextState: SyncStateRecord = {
            ...node.state,
            nextSeq,
            lastHlc: hlcGen.current(),
            entityHlcs,
          };
          staged.push(() => {
            node.outbox.set(opId, item);
            node.state = nextState;
          });
        }
      }

      if (node.failNextResolveStage === 'conflict') {
        node.failNextResolveStage = undefined;
        throw new Error('Simulated conflict update failure during conflict resolution');
      }
      staged.push(() => {
        node.conflicts.set(conflict.conflictId, { ...conflict, resolved: true });
      });

      for (const fn of staged) fn();
      return true;
    },
    getAppliedOp: async (opId) => node.appliedOps.get(opId),
    pruneAppliedOpsBefore: async (cutoffMs, limit = 200) => {
      let deleted = 0;
      for (const [k, v] of node.appliedOps.entries()) {
        if (deleted >= limit) break;
        if (v.appliedAt <= cutoffMs) {
          node.appliedOps.delete(k);
          deleted += 1;
        }
      }
      return deleted;
    },
    getLibrarySnapshot: async () => ({
      books: Array.from(node.books.values()),
      bookmarks: Array.from(node.bookmarks.values()),
      highlights: Array.from(node.highlights.values()),
      sessions: Array.from(node.sessions.values()),
    }),
    runAtomicRemoteTx: async (opIdsToCheck, mutator) => {
      if (node.failNextRemoteTx) {
        node.failNextRemoteTx = false;
        throw new Error('Simulated IndexedDB transaction abort');
      }
      const appliedOpIds = new Set(opIdsToCheck.filter((id) => node.appliedOps.has(id)));
      const staged: Array<() => void> = [];
      const writes: RemoteSyncWriteOps = {
        putState: async (s) => {
          staged.push(() => {
            node.state = { ...s };
          });
        },
        putBook: async (b) => {
          staged.push(() => {
            node.books.set(b.id, { ...b });
          });
        },
        putBookmark: async (bm) => {
          staged.push(() => {
            node.bookmarks.set(bm.id, { ...bm });
          });
        },
        deleteBookmark: async (id) => {
          staged.push(() => {
            node.bookmarks.delete(id);
          });
        },
        putHighlight: async (hl) => {
          staged.push(() => {
            node.highlights.set(hl.id, { ...hl });
          });
        },
        deleteHighlight: async (id) => {
          staged.push(() => {
            node.highlights.delete(id);
          });
        },
        putSession: async (ses) => {
          staged.push(() => {
            node.sessions.set(ses.id, { ...ses });
          });
        },
        deleteSession: async (id) => {
          staged.push(() => {
            node.sessions.delete(id);
          });
        },
        putDevice: async (dev) => {
          staged.push(() => {
            node.devices.set(dev.deviceId, { ...dev });
          });
        },
        putPendingBook: async (pb) => {
          staged.push(() => {
            node.pendingBooks.set(pb.sha256.toLowerCase(), { ...pb });
          });
        },
        deletePendingBook: async (sha) => {
          staged.push(() => {
            node.pendingBooks.delete(sha.toLowerCase());
          });
        },
        putTombstone: async (tb) => {
          staged.push(() => {
            node.tombstones.set(tb.key, { ...tb });
          });
        },
        putConflict: async (c) => {
          staged.push(() => {
            node.conflicts.set(c.conflictId, { ...c });
          });
        },
        putAppliedOp: async (op) => {
          staged.push(() => {
            node.appliedOps.set(op.opId, op);
          });
        },
      };

      const result = await mutator(
        {
          state: node.state
            ? { ...node.state, entityHlcs: normalizeEntityHlcs(node.state.entityHlcs) }
            : {
                key: 'local',
                enabled: false,
                deviceId: 'none',
                deviceName: 'none',
                keyEpoch: 1,
                nextSeq: 1,
                entityHlcs: emptyEntityHlcs(),
              },
          books: Array.from(node.books.values()),
          bookmarks: Array.from(node.bookmarks.values()),
          highlights: Array.from(node.highlights.values()),
          sessions: Array.from(node.sessions.values()),
          devices: Array.from(node.devices.values()),
          pendingBooks: Array.from(node.pendingBooks.values()),
          tombstones: Array.from(node.tombstones.values()),
          conflicts: Array.from(node.conflicts.values()),
          appliedOpIds,
        },
        writes
      );

      for (const fn of staged) fn();
      return result;
    },
    clearSyncData: async () => {
      node.state = undefined;
      node.devices.clear();
      node.outbox.clear();
      node.appliedOps.clear();
      node.pendingBooks.clear();
      node.tombstones.clear();
      node.conflicts.clear();
    },
  };

  node.driver = driver;
  node.engine = new SyncEngine({
    store: driver,
    storage: node.storage,
    fetchImpl: params.fetchImpl,
    now: params.now,
    isOnline: () => node.online,
    defaultDeviceName: params.name,
    getSettings: () => node.settings,
    onRemoteSettingsApplied: (next) => {
      // Remote apply MUST NOT append to node.storage journal
      node.settings = cloneSettings(next);
    },
    onRemoteLibraryChanged: async () => {
      // No-op in headless test node
    },
  });

  return node;
}

async function pairNodes(
  initiator: FakeDeviceNode,
  joiner: FakeDeviceNode,
  advanceClock: (ms: number) => void
): Promise<{ sasA: string; sasB: string }> {
  const init = await initiator.engine.startPairingAsInitiator({
    serverUrl: RELAY_URL,
    deviceName: initiator.name,
  });
  advanceClock(500);

  // Step 2: Joiner locks commitB (SAS is NOT available until commit-before-reveal completes)
  const claim = await joiner.engine.claimPairingAsJoiner({
    serverUrl: RELAY_URL,
    code: init.code,
    deviceName: joiner.name,
  });
  expect(claim.sasCode).toBeUndefined();
  advanceClock(500);

  // Step 3: Initiator observes commitB and reveals (ePubA, nonceA, sigA)
  const status1 = await initiator.engine.pollInitiatorPairingStatus();
  expect(status1.status).toBe('claimed');
  expect(status1.revealASent).toBe(true);
  expect(status1.sasCode).toBeUndefined();
  advanceClock(500);

  // Step 4: Joiner verifies commitA + sigA, reveals (ePubB, nonceB, sigB), derives SAS
  const joinPollSas = await joiner.engine.pollJoinerPairingResult();
  expect(joinPollSas).toBe('sas_ready');
  const joinPending = joiner.engine.getPendingJoinerPairing();
  expect(joinPending?.sasCode).toMatch(/^\d{6}$/);
  advanceClock(500);

  // Step 5: Initiator verifies commitB + sigB, derives identical transcript-bound SAS
  const status2 = await initiator.engine.pollInitiatorPairingStatus();
  expect(status2.status).toBe('claimed');
  expect(status2.sasCode).toBe(joinPending?.sasCode);

  // Must refuse approval if SAS confirmation is false on initiator
  await expect(
    initiator.engine.approvePairing({ sasConfirmed: false })
  ).rejects.toThrow(/6-digit/);

  await initiator.engine.approvePairing({ sasConfirmed: true });
  advanceClock(500);

  // Must NOT consume the single-use approved result on joiner if SAS is unconfirmed!
  const unconfirmedRes = await joiner.engine.pollJoinerPairingResult({ sasConfirmed: false });
  expect(unconfirmedRes).toBe('sas_ready');
  advanceClock(200);

  const res = await joiner.engine.pollJoinerPairingResult({ sasConfirmed: true });
  expect(res).toBe('approved');
  advanceClock(500);

  // One more pass so initiator receives joiner's encrypted device_meta (long-term ECDH key + name)
  await initiator.engine.syncNow();
  await joiner.engine.syncNow();

  return { sasA: status2.sasCode!, sasB: joinPending!.sasCode! };
}

const BOOK_SHA = '1111111111111111111111111111111111111111111111111111111111111111';
const OTHER_SHA = '2222222222222222222222222222222222222222222222222222222222222222';

function makeBook(id: string, sha256: string, title = 'The Quiet Reader'): BookRecord {
  return {
    id,
    title,
    author: 'A. Writer',
    description: 'Concise editorial summary.',
    categories: ['Fiction'],
    format: 'epub',
    fileSize: 512_000,
    contentSha256: sha256,
    coverDataUrl: 'data:image/png;base64,SUPER_LARGE_LOCAL_COVER_DATA',
    epubLocationsCache: '{"cached":true}',
    status: 'currently_reading',
    isFavorite: true,
    personalNotes: '',
    addedAt: 1_766_500_000_000,
    progress: { percentage: 31, cfi: 'epubcfi(/6/20!/4/2/10:0)', label: 'Chapter 10' },
    readingSeconds: 0,
  };
}

describe('Phase 2C SyncEngine + Real Phase 2B Relay Integration', () => {
  let harness: TestD1Harness;
  let env: Env;
  let clockMs: number;
  let pushedBodies: string[];
  let injectTransientError: number | null;
  let relayFetch: typeof fetch;
  let ipCounter: number;

  beforeEach(() => {
    harness = createTestD1();
    clockMs = 1_766_500_000_000;
    pushedBodies = [];
    injectTransientError = null;
    ipCounter = 1;
    env = {
      DB: harness.db,
      ENVIRONMENT: 'production',
      ALLOWED_ORIGINS: ORIGIN,
      RATE_LIMIT_SALT: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      PAIRING_LOOKUP_SECRET: '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff',
    };

    relayFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (url.endsWith('/v1/sync/push') && method === 'POST') {
        if (injectTransientError !== null) {
          const status = injectTransientError;
          injectTransientError = null;
          return new Response(JSON.stringify({ error: 'temp_unavailable', message: 'Retry later' }), {
            status,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
          });
        }
        pushedBodies.push(bodyStr);
      }

      const headers = new Headers(init?.headers);
      headers.set('Origin', ORIGIN);
      headers.set('CF-Connecting-IP', `203.0.113.${(ipCounter++ % 200) + 1}`);

      const req = new Request(url, {
        method,
        headers,
        body: method === 'POST' ? bodyStr : undefined,
      });
      return handleRelayRequest(req, env, clockMs);
    }) as typeof fetch;
  });

  afterEach(() => {
    harness.close();
  });

  const advance = (ms: number) => {
    clockMs += ms;
  };

  it('syncs 3 devices end-to-end with SAS pairing, pending-book auto-attach, same-title safety, zero binaries, and device-local prefs', async () => {
    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Phone B', fetchImpl: relayFetch, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Tablet C', fetchImpl: relayFetch, now: () => clockMs });

    // Seed Device A with a book, binary sentinel, bookmark, highlight, session, and custom prefs
    const bookA = makeBook('book-local-a', BOOK_SHA);
    bookA.personalNotes = 'Initial reflection from Laptop A.';
    bookA.readingSeconds = 600;
    devA.books.set(bookA.id, bookA);
    devA.bookFiles.set(bookA.id, 'EPUB_RAW_BINARY_SENTINEL_DO_NOT_UPLOAD');
    devA.bookmarks.set('bm-1', {
      id: 'bm-1',
      bookId: bookA.id,
      title: 'Opening Scene',
      location: { percentage: 31, cfi: 'epubcfi(/6/20!/4/2/10:0)' },
      createdAt: clockMs,
    });
    devA.highlights.set('hl-1', {
      id: 'hl-1',
      bookId: bookA.id,
      quote: 'Exact Malayalam passage മലയാളം',
      note: 'Saved margin note',
      color: 'amber',
      customColor: '#C87D2E',
      styleId: 'style-vocab',
      purposeLabel: 'Vocabulary',
      createdAt: clockMs,
      updatedAt: clockMs,
      cfiRange: 'epubcfi(/6/20!/4/2/10:0,/4/2/10:25)',
      locationLabel: 'Chapter 10',
      percentage: 31,
    });
    devA.sessions.set(`ses-${bookA.id}-2026-12-23`, {
      id: `ses-${bookA.id}-2026-12-23`,
      bookId: bookA.id,
      dateKey: '2026-12-23',
      seconds: 600,
      startedAt: clockMs - 600_000,
      endedAt: clockMs,
    });
    // Change both syncable and device-local preferences on A
    devA.settings.reader.fontSize = 23;
    devA.settings.reader.readingTheme = 'midnight';
    devA.settings.libraryView = 'list';
    devA.settings.accessibility.largerTouchTargets = true;

    // Device B ALREADY has the same book imported locally (different local ID!)
    const bookB = makeBook('book-local-b', BOOK_SHA);
    bookB.progress = { percentage: 0 };
    bookB.isFavorite = false;
    bookB.readingSeconds = 0;
    devB.books.set(bookB.id, bookB);
    devB.bookFiles.set(bookB.id, 'LOCAL_FILE_B_NEVER_REPLACED');

    // Device C does NOT have the book yet (will receive syncPendingBooks!)
    // Also give Device C a DIFFERENT file with the SAME title to confirm zero false merge!
    const diffBookC = makeBook('book-diff-c', OTHER_SHA, 'The Quiet Reader');
    devC.books.set(diffBookC.id, diffBookC);
    devC.bookFiles.set(diffBookC.id, 'DIFFERENT_EDITION_BINARY_C');

    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devC, advance);

    // Sync Device B and Device C so initial snapshot delivers to both
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    // Verify Device B merged into its existing bookId without overwriting local cover or binary
    const syncedBookB = devB.books.get('book-local-b')!;
    expect(syncedBookB.progress.cfi).toBe('epubcfi(/6/20!/4/2/10:0)');
    expect(syncedBookB.personalNotes).toBe('Initial reflection from Laptop A.');
    expect(syncedBookB.coverDataUrl).toBe(bookB.coverDataUrl);
    expect(devB.bookFiles.get('book-local-b')).toBe('LOCAL_FILE_B_NEVER_REPLACED');
    expect(devB.bookmarks.get('bm-1')?.bookId).toBe('book-local-b');
    expect(devB.highlights.get('hl-1')?.quote).toBe('Exact Malayalam passage മലയാളം');
    expect(devB.highlights.get('hl-1')?.purposeLabel).toBe('Vocabulary');
    expect(devB.sessions.size).toBe(1);
    expect(Array.from(devB.sessions.values())[0].seconds).toBe(600);
    // Syncable prefs synced; device-local prefs stayed untouched!
    expect(devB.settings.reader.fontSize).toBe(23);
    expect(devB.settings.reader.readingTheme).toBe('midnight');
    expect(devB.settings.libraryView).toBe('grid');
    expect(devB.settings.accessibility.largerTouchTargets).toBe(false);
    // Remote preference apply MUST NOT write into journal (zero loop!)
    expect(readPrefJournal(devB.storage)).toHaveLength(0);

    // Verify Device C kept DIFFERENT-SHA same-title book separate AND stored BOOK_SHA in pendingBooks
    expect(devC.books.get('book-diff-c')?.personalNotes).toBe('');
    const pendingC = devC.pendingBooks.get(BOOK_SHA)!;
    expect(pendingC.awaitingLocalFile).toBe(true);
    expect(pendingC.title).toBe('The Quiet Reader');
    expect(pendingC.highlights).toHaveLength(1);
    expect(pendingC.bookmarks).toHaveLength(1);
    expect(pendingC.sessions).toHaveLength(1);

    // Device C imports the matching file later -> waiting state attaches automatically!
    const importedC = devC.attachPendingOnLocalImport(
      makeBook('book-newly-imported-c', BOOK_SHA),
      'NEW_BINARY_C'
    );
    expect(importedC.personalNotes).toBe('Initial reflection from Laptop A.');
    expect(importedC.progress.percentage).toBe(31);
    expect(devC.pendingBooks.has(BOOK_SHA)).toBe(false);
    expect(devC.highlights.get('hl-1')?.bookId).toBe('book-newly-imported-c');
    expect(devC.bookmarks.get('bm-1')?.bookId).toBe('book-newly-imported-c');
    expect(devC.bookFiles.get('book-newly-imported-c')).toBe('NEW_BINARY_C');

    // Verify zero binaries, zero cover data URLs, zero cache, zero plaintext reached the relay!
    const allWire = pushedBodies.join(' ');
    expect(allWire).not.toContain('EPUB_RAW_BINARY_SENTINEL');
    expect(allWire).not.toContain('SUPER_LARGE_LOCAL_COVER_DATA');
    expect(allWire).not.toContain('The Quiet Reader');
    expect(allWire).not.toContain('Initial reflection');
    expect(allWire).not.toContain('Exact Malayalam passage');
    expect(allWire).not.toContain('cached');

    // Relay mailbox is completely empty after both B & C ACKed!
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get()).toEqual({ c: 0 });
  });

  it('handles offline queue, preference journal, transient retry backoff, concurrent conflicts, per-device sessions, and crash-safe ACK', async () => {
    const devA = createFakeDevice({ name: 'Desktop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Mobile B', fetchImpl: relayFetch, now: () => clockMs });

    const bookA = makeBook('book-a', BOOK_SHA);
    const bookB = makeBook('book-b', BOOK_SHA);
    bookA.personalNotes = 'Base note';
    bookB.personalNotes = 'Base note';
    devA.books.set(bookA.id, bookA);
    devB.books.set(bookB.id, bookB);
    devA.bookFiles.set(bookA.id, 'BIN_A');
    devB.bookFiles.set(bookB.id, 'BIN_B');

    await pairNodes(devA, devB, advance);

    // Go offline on both devices and perform concurrent conflicting note edits + same-day reading!
    devA.online = false;
    devB.online = false;

    devA.books.set(bookA.id, { ...bookA, personalNotes: 'Desktop diverging edit' });
    await devA.driver.enqueueLocalOps([createBookNotesSyncOp(bookA, 'Desktop diverging edit')!], clockMs);
    advance(100);
    devB.books.set(bookB.id, { ...bookB, personalNotes: 'Mobile diverging edit' });
    await devB.driver.enqueueLocalOps([createBookNotesSyncOp(bookB, 'Mobile diverging edit')!], clockMs);

    // Same-day reading sessions on both devices must SUM (300 + 420 = 720s) without replay double-count
    const sesA: ReadingSession = {
      id: `ses-${bookA.id}-2026-12-23`,
      bookId: bookA.id,
      dateKey: '2026-12-23',
      seconds: 300,
      startedAt: clockMs - 300_000,
      endedAt: clockMs,
    };
    const sesB: ReadingSession = {
      id: `ses-${bookB.id}-2026-12-23`,
      bookId: bookB.id,
      dateKey: '2026-12-23',
      seconds: 420,
      startedAt: clockMs - 420_000,
      endedAt: clockMs,
    };
    devA.sessions.set(sesA.id, sesA);
    devB.sessions.set(sesB.id, sesB);
    await devA.driver.enqueueLocalOps(
      [createSessionSyncOp(sesA, bookA, devA.state!.deviceId)!],
      clockMs
    );
    await devB.driver.enqueueLocalOps(
      [createSessionSyncOp(sesB, bookB, devB.state!.deviceId)!],
      clockMs
    );

    // Durable preference journal survives offline before draining to IndexedDB
    const nextPrefsA = cloneSettings(devA.settings);
    nextPrefsA.reader.lineHeight = 2.0;
    nextPrefsA.libraryView = 'list';
    const diffs = diffSyncableSettings(devA.settings, nextPrefsA);
    expect(diffs).toEqual([{ kind: 'preference', fieldKey: 'reader.lineHeight', value: 2.0 }]);
    appendPrefJournalEntries(diffs, clockMs, devA.storage);
    devA.settings = nextPrefsA;

    // While offline, syncNow reports offline_pending and keeps outbox intact
    await devA.engine.syncNow();
    expect((await devA.engine.getStatusSnapshot()).status).toBe('offline_pending');

    // Reconnect A with a transient 503 first -> verifies retry backoff scheduling
    devA.online = true;
    injectTransientError = 503;
    await expect(devA.engine.syncNow()).rejects.toThrow();
    const after503 = await devA.driver.getPendingOutbox();
    expect(after503.length).toBeGreaterThan(0);
    expect(after503[0].attempts).toBe(1);
    expect(after503[0].nextRetryAt).toBeGreaterThan(clockMs);

    // Advance past backoff window -> A pushes cleanly
    advance(10_000);
    await devA.engine.syncNow();
    expect(readPrefJournal(devA.storage)).toHaveLength(0);

    // Reconnect B: simulate crash during local IndexedDB commit -> MUST NOT ACK server packets!
    devB.online = true;
    devB.failNextRemoteTx = true;
    await expect(devB.engine.syncNow()).rejects.toThrow(/Simulated IndexedDB/);
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get()).not.toEqual({ c: 0 });

    // Retry B cleanly -> commits atomically, saves conflict verbatim, sums sessions, ACKs server!
    await devB.engine.syncNow();
    await devA.engine.syncNow();

    expect(devB.settings.reader.lineHeight).toBe(2.0);
    expect(devB.settings.libraryView).toBe('grid');
    expect(devA.conflicts.size + devB.conflicts.size).toBeGreaterThanOrEqual(1);

    const conflictNode = devB.conflicts.size > 0 ? devB : devA;
    const conflict = Array.from(conflictNode.conflicts.values())[0];
    expect([conflict.localText, conflict.remoteText]).toContain('Desktop diverging edit');
    expect([conflict.localText, conflict.remoteText]).toContain('Mobile diverging edit');

    // Resolve conflict cleanly -> propagates resolved note with zero silent loss or recursive conflict
    const otherNode = conflictNode === devB ? devA : devB;
    const otherConflictsBefore = otherNode.conflicts.size;
    await conflictNode.engine.resolveConflict(conflict.conflictId, 'merged', 'Combined note A+B');
    await conflictNode.engine.syncNow();
    await otherNode.engine.syncNow();
    expect(devA.books.get('book-a')?.personalNotes).toBe('Combined note A+B');
    expect(devB.books.get('book-b')?.personalNotes).toBe('Combined note A+B');
    expect(otherNode.conflicts.size).toBe(otherConflictsBefore);

    // Same-day reading sessions summed accurately across A and B (300 + 420 = 720s)
    const totalA = Array.from(devA.sessions.values()).reduce((sum, s) => sum + s.seconds, 0);
    const totalB = Array.from(devB.sessions.values()).reduce((sum, s) => sum + s.seconds, 0);
    expect(totalA).toBe(720);
    expect(totalB).toBe(720);
  });

  it('enforces tombstones, safe book removal (never deletes local binary), retention-gap recovery, and revocation/key rotation', async () => {
    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Phone B', fetchImpl: relayFetch, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Tablet C', fetchImpl: relayFetch, now: () => clockMs });

    const bookA = makeBook('book-a', BOOK_SHA);
    const bookB = makeBook('book-b', BOOK_SHA);
    const bookC = makeBook('book-c', BOOK_SHA);
    devA.books.set(bookA.id, bookA);
    devB.books.set(bookB.id, bookB);
    devC.books.set(bookC.id, bookC);
    devA.bookFiles.set(bookA.id, 'BIN_A');
    devB.bookFiles.set(bookB.id, 'BIN_B_MUST_SURVIVE');
    devC.bookFiles.set(bookC.id, 'BIN_C_MUST_SURVIVE');

    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devC, advance);
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    // Create a highlight on A and sync to B & C
    const hl: Highlight = {
      id: 'hl-del-1',
      bookId: bookA.id,
      quote: 'Passage to delete',
      note: 'old note',
      color: 'rose',
      createdAt: clockMs,
      updatedAt: clockMs,
      locationLabel: 'Ch 1',
      percentage: 10,
    };
    devA.highlights.set(hl.id, hl);
    await devA.driver.enqueueLocalOps([createHighlightUpsertSyncOp(hl, bookA)!], clockMs);
    await devA.engine.syncNow();
    await devB.engine.syncNow();
    await devC.engine.syncNow();
    expect(devB.highlights.has('hl-del-1')).toBe(true);

    // Offline stale update on C created BEFORE A deletes hl-del-1
    devC.online = false;
    await devC.driver.enqueueLocalOps(
      [createHighlightUpsertSyncOp({ ...hl, bookId: bookC.id, note: 'stale edit' }, bookC)!],
      clockMs + 100
    );

    // A deletes hl-del-1 AND removes bookA from library (later HLC)
    advance(5_000);
    await devA.driver.enqueueLocalOps([createHighlightDeleteSyncOp('hl-del-1', bookA)!], clockMs);
    await devA.driver.enqueueLocalOps([createBookDeleteSyncOp(bookA)!], clockMs);
    await devA.engine.syncNow();

    // B pulls deletion: highlight removed, BUT local bookFile & BookRecord remain untouched!
    await devB.engine.syncNow();
    expect(devB.highlights.has('hl-del-1')).toBe(false);
    expect(devB.books.has('book-b')).toBe(true);
    expect(devB.bookFiles.get('book-b')).toBe('BIN_B_MUST_SURVIVE');

    // C reconnects: tombstone blocks stale edit from resurrecting highlight!
    devC.online = true;
    await devC.engine.syncNow();
    await devB.engine.syncNow();
    expect(devC.highlights.has('hl-del-1')).toBe(false);
    expect(devB.highlights.has('hl-del-1')).toBe(false);

    // Simulate C offline > 30 days: A pushes a bookmark, cron expires it & flags retentionGap
    const bmLate: Bookmark = {
      id: 'bm-after-gap',
      bookId: bookA.id,
      title: 'Post-Gap Bookmark',
      location: { percentage: 80, cfi: 'epubcfi(/6/50!/4/2:0)' },
      createdAt: clockMs,
    };
    devA.bookmarks.set(bmLate.id, bmLate);
    await devA.driver.enqueueLocalOps([createBookmarkUpsertSyncOp(bmLate, bookA)!], clockMs);
    await devA.engine.syncNow();

    advance(PACKET_RETENTION_TTL_MS + 60_000);
    await runCleanup(env, clockMs);

    // C wakes up -> sees retentionGap -> sends snapshot_request -> A replies -> C recovers bm-after-gap!
    const gapPull = await devC.engine.syncNow();
    expect(gapPull.retentionGapTriggered).toBe(true);
    await devA.engine.syncNow(); // A receives snapshot_request and pushes full snapshot
    await devC.engine.syncNow(); // C receives recovered bookmark
    expect(devC.bookmarks.has('bm-after-gap')).toBe(true);

    // Now A revokes B -> key epoch rotates 1 -> 2 wrapped pairwise for C's long-term ECDH key!
    const rot = await devA.engine.revokeDevice(devB.state!.deviceId);
    expect(rot.newKeyEpoch).toBe(2);

    // B is rejected immediately with 403 and disables local sync safely
    await expect(devB.engine.syncNow()).rejects.toThrow(/revoked/i);
    expect((await devB.engine.getStatusSnapshot()).enabled).toBe(false);

    // A pushes epoch-2 progress -> C unwraps epoch-2 key and applies cleanly!
    advance(1_000);
    await devA.driver.enqueueLocalOps(
      [createBookProgressSyncOp(bookA, { percentage: 88, cfi: 'epubcfi(/6/56!/4/2:0)' })!],
      clockMs
    );
    await devA.engine.syncNow();
    const cAfterRot = await devC.engine.syncNow();
    expect(cAfterRot.rotatedToEpoch).toBe(2);
    expect(devC.books.get('book-c')?.progress.percentage).toBe(88);
    expect(devC.state?.keyEpoch).toBe(2);
  });

  it('H1: rejects forged, unsigned, tampered, wrong-epoch, revoked-sender, and deferred invalid key rotations without ACKing or changing active syncKey', async () => {
    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Revoked B', fetchImpl: relayFetch, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Tablet C', fetchImpl: relayFetch, now: () => clockMs });

    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devC, advance);
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    const groupId = devA.state!.groupId!;
    const oldSyncKey = devA.state!.syncKey!;
    const originalCSyncKey = devC.state!.syncKey!;
    const originalCKeyRaw = new Uint8Array(
      await crypto.subtle.exportKey('raw', originalCSyncKey)
    );

    const buildRotationPacket = async (opts: {
      opId: string;
      senderDeviceId: string;
      signingKey: CryptoKey | null;
      oldEpoch?: number;
      newEpoch?: number;
      innerGroupId?: string;
      entityId?: string;
      tamperBundle?: boolean;
      embedFakePubKey?: JsonWebKey;
      sigOverride?: string;
      encryptKey?: CryptoKey;
      envelopeEpoch?: number;
    }): Promise<EncryptedSyncPacket> => {
      const oldEpoch = opts.oldEpoch ?? 1;
      const newEpoch = opts.newEpoch ?? 2;
      const fakeNewKey = await generateSyncGroupKey();
      const bundle = await wrapSyncKeyForEpochRotation({
        newSyncKey: fakeNewKey,
        peerIdentityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
        fromDeviceId: opts.senderDeviceId,
        toDeviceId: devC.state!.deviceId,
        newKeyEpoch: newEpoch,
      });
      const bundles: Record<string, WrappedKeyBundle> = {
        [devC.state!.deviceId]: bundle,
      };
      const fields = {
        groupId: opts.innerGroupId ?? groupId,
        senderDeviceId: opts.senderDeviceId,
        opId: opts.opId,
        deviceSeq: 900,
        hlc: `${String(clockMs).padStart(13, '0')}-00001-${opts.senderDeviceId}`,
        oldKeyEpoch: oldEpoch,
        newKeyEpoch: newEpoch,
        bundles,
      };
      const signature =
        opts.sigOverride !== undefined
          ? opts.sigOverride
          : opts.signingKey
            ? await signKeyRotationPayload({ privateKey: opts.signingKey, fields })
            : undefined;
      const finalBundles = opts.tamperBundle
        ? {
            [devC.state!.deviceId]: {
              ...bundle,
              ciphertext: `${bundle.ciphertext.slice(0, -4)}AAAA`,
            },
          }
        : bundles;
      const payload: SyncOperationPayload = {
        opId: opts.opId,
        senderDeviceId: opts.senderDeviceId,
        deviceSeq: 900,
        hlc: fields.hlc,
        entityType: 'key_rotation',
        entityId: opts.entityId ?? `epoch-${newEpoch}`,
        action: 'upsert',
        data: {
          groupId: fields.groupId,
          oldKeyEpoch: oldEpoch,
          newKeyEpoch: newEpoch,
          bundles: finalBundles,
          ...(signature !== undefined ? { signature } : {}),
          ...(opts.embedFakePubKey ? { senderPubSignJwk: opts.embedFakePubKey } : {}),
        },
      };
      return encryptSyncPayload({
        payload,
        syncKey: opts.encryptKey ?? oldSyncKey,
        groupId,
        keyEpoch: opts.envelopeEpoch ?? oldEpoch,
      });
    };

    // Simulate a compromised relay serving malicious/malformed rotation packets to C
    let queuedRelayPackets: EncryptedSyncPacket[] = [];
    const ackedIds: string[] = [];
    const maliciousRelayFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sync/pull') {
        return new Response(
          JSON.stringify({
            packets: queuedRelayPackets,
            hasMore: false,
            retentionGap: false,
            currentKeyEpoch: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/v1/sync/ack') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { packetIds?: string[] };
        ackedIds.push(...(parsed.packetIds ?? []));
        return new Response(
          JSON.stringify({ ackedCount: parsed.packetIds?.length ?? 0, deletedPacketsCount: 0 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return relayFetch(input, init);
    };

    const devCMal = createFakeDevice({ name: 'Tablet C Test', fetchImpl: maliciousRelayFetch, now: () => clockMs });
    devCMal.state = { ...devC.state! };
    for (const [k, v] of devC.devices.entries()) devCMal.devices.set(k, { ...v });
    // Mark B as revoked locally on C too
    const bOnC = devCMal.devices.get(devB.state!.deviceId)!;
    devCMal.devices.set(bOnC.deviceId, { ...bOnC, revokedAt: clockMs });

    const cases: Array<{ name: string; pkt: EncryptedSyncPacket }> = [
      {
        name: 'missing signature',
        pkt: await buildRotationPacket({
          opId: 'op-rot-missing-sig',
          senderDeviceId: devA.state!.deviceId,
          signingKey: null,
        }),
      },
      {
        name: 'invalid signature',
        pkt: await buildRotationPacket({
          opId: 'op-rot-bad-sig',
          senderDeviceId: devA.state!.deviceId,
          signingKey: devA.state!.identitySignPrivateKey!,
          sigOverride: btoa('x'.repeat(64)),
        }),
      },
      {
        name: 'tampered bundle payload',
        pkt: await buildRotationPacket({
          opId: 'op-rot-tampered',
          senderDeviceId: devA.state!.deviceId,
          signingKey: devA.state!.identitySignPrivateKey!,
          tamperBundle: true,
        }),
      },
      {
        name: 'modified group ID',
        pkt: await buildRotationPacket({
          opId: 'op-rot-wrong-group',
          senderDeviceId: devA.state!.deviceId,
          signingKey: devA.state!.identitySignPrivateKey!,
          innerGroupId: 'grp-forged-other-group',
        }),
      },
      {
        name: 'spoofed sender identity signed by attacker with embedded fake public key',
        pkt: await buildRotationPacket({
          opId: 'op-rot-spoofed-sender',
          senderDeviceId: devA.state!.deviceId,
          signingKey: devB.state!.identitySignPrivateKey!,
          embedFakePubKey: devB.state!.identitySignPublicJwk!,
        }),
      },
      {
        name: 'incorrect stale/equal key epoch',
        pkt: await buildRotationPacket({
          opId: 'op-rot-bad-epoch',
          senderDeviceId: devA.state!.deviceId,
          signingKey: devA.state!.identitySignPrivateKey!,
          oldEpoch: 1,
          newEpoch: 1,
        }),
      },
      {
        name: 'mismatched entityId vs newKeyEpoch',
        pkt: await buildRotationPacket({
          opId: 'op-rot-bad-entity-id',
          senderDeviceId: devA.state!.deviceId,
          signingKey: devA.state!.identitySignPrivateKey!,
          oldEpoch: 1,
          newEpoch: 2,
          entityId: 'epoch-99',
        }),
      },
      {
        name: 'revoked sender with its own valid signature',
        pkt: await buildRotationPacket({
          opId: 'op-rot-revoked-sender',
          senderDeviceId: devB.state!.deviceId,
          signingKey: devB.state!.identitySignPrivateKey!,
        }),
      },
    ];

    for (const tc of cases) {
      queuedRelayPackets = [tc.pkt];
      ackedIds.length = 0;
      const res = await devCMal.engine.syncNow();
      expect(res.rotatedToEpoch, tc.name).toBeUndefined();
      expect(devCMal.state?.keyEpoch, tc.name).toBe(1);
      expect(ackedIds, tc.name).not.toContain(tc.pkt.packetId);
      expect(devCMal.appliedOps.has(tc.pkt.packetId), tc.name).toBe(false);
      const currentRaw = new Uint8Array(
        await crypto.subtle.exportKey('raw', devCMal.state!.syncKey!)
      );
      expect(Array.from(currentRaw), tc.name).toEqual(Array.from(originalCKeyRaw));
    }

    // Valid signed rotation from A (1 -> 2) alongside a forged deferred rotation (2 -> 3)
    // in the same pull batch: epoch 2 succeeds and is ACKed, forged epoch 3 is rejected & NOT ACKed!
    const validEpoch2Key = await generateSyncGroupKey();
    const validBundle2 = await wrapSyncKeyForEpochRotation({
      newSyncKey: validEpoch2Key,
      peerIdentityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
      fromDeviceId: devA.state!.deviceId,
      toDeviceId: devC.state!.deviceId,
      newKeyEpoch: 2,
    });
    const validRotFields = {
      groupId,
      senderDeviceId: devA.state!.deviceId,
      opId: 'op-rot-valid-epoch-2',
      deviceSeq: 901,
      hlc: `${String(clockMs + 100).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
      oldKeyEpoch: 1,
      newKeyEpoch: 2,
      bundles: { [devC.state!.deviceId]: validBundle2 },
    };
    const validRotSig = await signKeyRotationPayload({
      privateKey: devA.state!.identitySignPrivateKey!,
      fields: validRotFields,
    });
    const validEpoch2Pkt = await encryptSyncPayload({
      payload: {
        opId: validRotFields.opId,
        senderDeviceId: validRotFields.senderDeviceId,
        deviceSeq: validRotFields.deviceSeq,
        hlc: validRotFields.hlc,
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'upsert',
        data: {
          groupId,
          oldKeyEpoch: 1,
          newKeyEpoch: 2,
          bundles: validRotFields.bundles,
          signature: validRotSig,
        },
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });
    const forgedDeferredEpoch3Pkt = await buildRotationPacket({
      opId: 'op-rot-forged-deferred-3',
      senderDeviceId: devA.state!.deviceId,
      signingKey: devB.state!.identitySignPrivateKey!,
      oldEpoch: 2,
      newEpoch: 3,
      encryptKey: validEpoch2Key,
      envelopeEpoch: 2,
    });

    queuedRelayPackets = [validEpoch2Pkt, forgedDeferredEpoch3Pkt];
    ackedIds.length = 0;
    const mixedRes = await devCMal.engine.syncNow();
    expect(mixedRes.rotatedToEpoch).toBe(2);
    expect(devCMal.state?.keyEpoch).toBe(2);
    expect(ackedIds).toContain('op-rot-valid-epoch-2');
    expect(ackedIds).not.toContain('op-rot-forged-deferred-3');
    expect(devCMal.appliedOps.has('op-rot-forged-deferred-3')).toBe(false);
  });

  it('rejects tampered commitments, reveals, identity keys, transcript signatures, and unconfirmed joiner SAS during v2 pairing', async () => {
    const mutateCases: Array<{
      name: string;
      tamper: (url: string, json: Record<string, unknown>) => Record<string, unknown>;
      step: 'init_claim' | 'initiator_status_1' | 'joiner_result_1' | 'initiator_status_2';
    }> = [
      {
        name: 'tampered commitA on claim response',
        step: 'init_claim',
        tamper: (_u, j) => ({ ...j, commitA: '0'.repeat(64) }),
      },
      {
        name: 'tampered nonceA on revealA',
        step: 'joiner_result_1',
        tamper: (_u, j) => {
          const rev = j.revealA as Record<string, unknown>;
          return { ...j, revealA: { ...rev, nonceA: bytesToBase64(new Uint8Array(32)) } };
        },
      },
      {
        name: 'tampered sigA on revealA',
        step: 'joiner_result_1',
        tamper: (_u, j) => {
          const rev = j.revealA as Record<string, unknown>;
          return { ...j, revealA: { ...rev, sigA: bytesToBase64(new Uint8Array(64)) } };
        },
      },
      {
        name: 'tampered commitB on status response',
        step: 'initiator_status_1',
        tamper: (_u, j) => ({ ...j, commitB: 'f'.repeat(64) }),
      },
      {
        name: 'tampered nonceB on revealB',
        step: 'initiator_status_2',
        tamper: (_u, j) => {
          const rev = j.revealB as Record<string, unknown>;
          return {
            ...j,
            revealB: {
              ...rev,
              nonceB: bytesToBase64(new Uint8Array(32)),
            },
          };
        },
      },
      {
        name: 'tampered sigB on revealB',
        step: 'initiator_status_2',
        tamper: (_u, j) => {
          const rev = j.revealB as Record<string, unknown>;
          return { ...j, revealB: { ...rev, sigB: bytesToBase64(new Uint8Array(64)) } };
        },
      },
    ];

    for (const tc of mutateCases) {
      let intercept: ((url: string, json: Record<string, unknown>) => Record<string, unknown>) | null =
        null;
      const customFetch: typeof fetch = async (input, init) => {
        const res = await relayFetch(input, init);
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (intercept && res.ok) {
          const json = (await res.clone().json()) as Record<string, unknown>;
          const mutated = intercept(url, json);
          return new Response(JSON.stringify(mutated), {
            status: res.status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return res;
      };

      const nodeA = createFakeDevice({
        name: `H2A-${tc.step}`,
        fetchImpl: customFetch,
        now: () => clockMs,
      });
      const nodeB = createFakeDevice({
        name: `H2B-${tc.step}`,
        fetchImpl: customFetch,
        now: () => clockMs,
      });

      const init = await nodeA.engine.startPairingAsInitiator({
        serverUrl: RELAY_URL,
        deviceName: nodeA.name,
      });
      clockMs += 300;

      if (tc.step === 'init_claim') {
        intercept = (url, json) => (url.endsWith('/v1/pair/claim') ? tc.tamper(url, json) : json);
        await nodeB.engine.claimPairingAsJoiner({
          serverUrl: RELAY_URL,
          code: init.code,
          deviceName: nodeB.name,
        });
        intercept = null;
        clockMs += 300;
        await nodeA.engine.pollInitiatorPairingStatus();
        clockMs += 300;
        await expect(nodeB.engine.pollJoinerPairingResult(), tc.name).rejects.toThrow(/commitment/i);
        continue;
      }

      await nodeB.engine.claimPairingAsJoiner({
        serverUrl: RELAY_URL,
        code: init.code,
        deviceName: nodeB.name,
      });
      clockMs += 300;

      if (tc.step === 'initiator_status_1') {
        await nodeA.engine.pollInitiatorPairingStatus();
        clockMs += 300;
        intercept = (url, json) => (url.endsWith('/status') ? tc.tamper(url, json) : json);
        await expect(nodeA.engine.pollInitiatorPairingStatus(), tc.name).rejects.toThrow(/commitment/i);
        intercept = null;
        continue;
      }

      await nodeA.engine.pollInitiatorPairingStatus();
      clockMs += 300;

      if (tc.step === 'joiner_result_1') {
        intercept = (url, json) => (url.endsWith('/result') ? tc.tamper(url, json) : json);
        await expect(nodeB.engine.pollJoinerPairingResult(), tc.name).rejects.toThrow(
          /commitment|signature/i
        );
        intercept = null;
        continue;
      }

      await nodeB.engine.pollJoinerPairingResult();
      clockMs += 300;
      intercept = (url, json) => (url.endsWith('/status') ? tc.tamper(url, json) : json);
      await expect(nodeA.engine.pollInitiatorPairingStatus(), tc.name).rejects.toThrow(
        /commitment|signature/i
      );
      intercept = null;
    }

    // Group ID, initiatorPubSignJwk, and revealA substitution on approval MUST be rejected by joiner
    let approveResultMutator: ((json: Record<string, unknown>) => Record<string, unknown>) | null =
      null;
    const otherKeys = await generateDeviceIdentityKeys();

    // Cache the single-use approved response once so we can replay tampered variants against nodeB2
    let cachedApprovedJson: Record<string, unknown> | null = null;
    const nodeBReplayFetch: typeof fetch = async (input, initReq) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/result') && cachedApprovedJson) {
        const body = approveResultMutator ? approveResultMutator(cachedApprovedJson) : cachedApprovedJson;
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const res = await relayFetch(input, initReq);
      if (url.endsWith('/result') && res.ok) {
        const json = (await res.clone().json()) as Record<string, unknown>;
        if (json.status === 'approved') {
          cachedApprovedJson = json;
          if (approveResultMutator) {
            return new Response(JSON.stringify(approveResultMutator(json)), {
              status: res.status,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        }
      }
      return res;
    };
    const nodeA2 = createFakeDevice({ name: 'H2-IdA2', fetchImpl: relayFetch, now: () => clockMs });
    const nodeB2 = createFakeDevice({ name: 'H2-IdB2', fetchImpl: nodeBReplayFetch, now: () => clockMs });
    const init2 = await nodeA2.engine.startPairingAsInitiator({ serverUrl: RELAY_URL, deviceName: nodeA2.name });
    clockMs += 300;
    await nodeB2.engine.claimPairingAsJoiner({ serverUrl: RELAY_URL, code: init2.code, deviceName: nodeB2.name });
    clockMs += 300;
    await nodeA2.engine.pollInitiatorPairingStatus();
    clockMs += 300;
    await nodeB2.engine.pollJoinerPairingResult();
    clockMs += 300;
    await nodeA2.engine.pollInitiatorPairingStatus();
    await nodeA2.engine.approvePairing({ sasConfirmed: true });
    clockMs += 300;

    // First verify unconfirmed joiner refuses to consume the single-use result
    expect(await nodeB2.engine.pollJoinerPairingResult({ sasConfirmed: false })).toBe('sas_ready');
    expect(cachedApprovedJson).toBeNull();

    // Tampered groupId rejected
    approveResultMutator = (json) => ({ ...json, groupId: 'grp-evil-swap' });
    await expect(nodeB2.engine.pollJoinerPairingResult({ sasConfirmed: true })).rejects.toThrow(
      /identity mismatch/i
    );
    // Tampered initiatorPubSignJwk rejected
    approveResultMutator = (json) => ({ ...json, initiatorPubSignJwk: otherKeys.signPublicJwk });
    await expect(nodeB2.engine.pollJoinerPairingResult({ sasConfirmed: true })).rejects.toThrow(
      /identity mismatch/i
    );
    // Tampered revealA nonceA rejected
    approveResultMutator = (json) => ({
      ...json,
      revealA: { ...(json.revealA as Record<string, unknown>), nonceA: bytesToBase64(new Uint8Array(32)) },
    });
    await expect(nodeB2.engine.pollJoinerPairingResult({ sasConfirmed: true })).rejects.toThrow(
      /transcript mismatch/i
    );
    // Honest approved response succeeds cleanly
    approveResultMutator = null;
    expect(await nodeB2.engine.pollJoinerPairingResult({ sasConfirmed: true })).toBe('approved');
    expect(nodeB2.state?.groupId).toBe(nodeA2.state?.groupId);
  });

  it('F1: authenticates device_meta and rosterSig, pins long-term keys at pairing, and blocks roster/key poisoning and compromised-relay identity injection', async () => {
    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Phone B', fetchImpl: relayFetch, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Tablet C', fetchImpl: relayFetch, now: () => clockMs });
    const attacker = await generateDeviceIdentityKeys();
    const attackerId = 'dev-attacker-f1-0001';

    // Legitimate pairing A <-> B, then A <-> C (tests authenticated roster propagation + long-term key pinning)
    await pairNodes(devA, devB, advance);
    expect(devA.devices.get(devB.state!.deviceId)?.identityEcdhPubJwk.x).toBe(
      devB.state!.identityEcdhPublicJwk!.x
    );
    expect(devB.devices.get(devA.state!.deviceId)?.identityEcdhPubJwk.x).toBe(
      devA.state!.identityEcdhPublicJwk!.x
    );

    await pairNodes(devA, devC, advance);
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    // Both B and C learned each other ONLY via A's authenticated rosterSig + have pinned long-term keys
    expect(devB.devices.get(devC.state!.deviceId)?.identitySignPubJwk.x).toBe(
      devC.state!.identitySignPublicJwk!.x
    );
    expect(devB.devices.get(devC.state!.deviceId)?.identityEcdhPubJwk.x).toBe(
      devC.state!.identityEcdhPublicJwk!.x
    );
    expect(devC.devices.get(devB.state!.deviceId)?.identitySignPubJwk.x).toBe(
      devB.state!.identitySignPublicJwk!.x
    );
    expect(devB.devices.get(devC.state!.deviceId)?.name).toBe('Tablet C');
    expect(devC.devices.get(devB.state!.deviceId)?.name).toBe('Phone B');

    const groupId = devA.state!.groupId!;
    const syncKeyV1 = devA.state!.syncKey!;
    const origASignX = devA.devices.get(devA.state!.deviceId)!.identitySignPubJwk.x;
    const origCSignX = devA.devices.get(devC.state!.deviceId)!.identitySignPubJwk.x;
    const origCEcdhX = devA.devices.get(devC.state!.deviceId)!.identityEcdhPubJwk.x;

    // Build malicious relay wrapper serving arbitrary encrypted packets to A (simulating compromised relay + revoked peer holding syncKeyV1)
    let queuedPackets: EncryptedSyncPacket[] = [];
    const ackedIds: string[] = [];
    const malRelayFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sync/pull') {
        return new Response(
          JSON.stringify({ packets: queuedPackets, hasMore: false, retentionGap: false, currentKeyEpoch: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/v1/sync/ack') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { packetIds?: string[] };
        ackedIds.push(...(parsed.packetIds ?? []));
        return new Response(
          JSON.stringify({ ackedCount: parsed.packetIds?.length ?? 0, deletedPacketsCount: 0 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return relayFetch(input, init);
    };

    const devAMal = createFakeDevice({ name: 'Laptop A Test', fetchImpl: malRelayFetch, now: () => clockMs });
    devAMal.state = { ...devA.state! };
    for (const [k, v] of devA.devices.entries()) devAMal.devices.set(k, { ...v });
    // Mark B revoked locally on devAMal to test revoked-device metadata replay
    const bRec = devAMal.devices.get(devB.state!.deviceId)!;
    devAMal.devices.set(bRec.deviceId, { ...bRec, revokedAt: clockMs });

    const makeMetaPacket = async (opts: {
      opId: string;
      senderDeviceId: string;
      name: string;
      signPub: JsonWebKey;
      ecdhPub: JsonWebKey;
      signingPriv: CryptoKey | null;
      hlcOffset: number;
      roster?: Array<{
        deviceId: string;
        name: string;
        identitySignPubJwk: JsonWebKey;
        identityEcdhPubJwk: JsonWebKey;
      }>;
      rosterSigOverride?: string | null;
      rosterSigningPriv?: CryptoKey;
      rosterTimestampMs?: number;
      rosterNonce?: string;
    }): Promise<EncryptedSyncPacket> => {
      const hlc = `${String(clockMs + opts.hlcOffset).padStart(13, '0')}-00001-${opts.senderDeviceId}`;
      const deviceSeq = 800 + opts.hlcOffset;
      const rosterTs = opts.rosterTimestampMs ?? clockMs + opts.hlcOffset;
      const rosterNonce = opts.rosterNonce ?? `rn-${opts.opId}`;
      let rosterSig: string | undefined;
      let rosterDigest: string | undefined;
      if (opts.roster) {
        if (opts.rosterSigOverride === undefined) {
          rosterSig = await signDeviceRosterPayload({
            privateKey: opts.rosterSigningPriv ?? opts.signingPriv!,
            fields: {
              groupId,
              issuerDeviceId: opts.senderDeviceId,
              roster: opts.roster,
              rosterTimestampMs: rosterTs,
              rosterNonce,
            },
          });
        } else if (opts.rosterSigOverride !== null) {
          rosterSig = opts.rosterSigOverride;
        }
        if (rosterSig) {
          rosterDigest = await computeDeviceRosterDigest({
            groupId,
            issuerDeviceId: opts.senderDeviceId,
            roster: opts.roster,
            rosterTimestampMs: rosterTs,
            rosterNonce,
            rosterSig,
          });
        }
      }
      const metaSig = opts.signingPriv
        ? await signDeviceMetaPayload({
            privateKey: opts.signingPriv,
            fields: {
              groupId,
              senderDeviceId: opts.senderDeviceId,
              opId: opts.opId,
              deviceSeq,
              hlc,
              name: opts.name,
              identitySignPubJwk: opts.signPub,
              identityEcdhPubJwk: opts.ecdhPub,
              ...(rosterDigest !== undefined ? { rosterDigest } : {}),
            },
          })
        : undefined;
      return encryptSyncPayload({
        payload: {
          opId: opts.opId,
          senderDeviceId: opts.senderDeviceId,
          deviceSeq,
          hlc,
          entityType: 'device_meta',
          entityId: opts.senderDeviceId,
          action: 'upsert',
          data: {
            deviceMetaVersion: PAIRING_PROTOCOL_VERSION,
            groupId,
            deviceId: opts.senderDeviceId,
            name: opts.name,
            identitySignPubJwk: opts.signPub,
            identityEcdhPubJwk: opts.ecdhPub,
            ...(metaSig ? { metaSig } : {}),
            ...(opts.roster
              ? {
                  roster: opts.roster,
                  rosterTimestampMs: rosterTs,
                  rosterNonce,
                  ...(rosterSig ? { rosterSig } : {}),
                }
              : {}),
          },
        },
        syncKey: syncKeyV1,
        groupId,
        keyEpoch: 1,
      });
    };

    // Attack 1 + 10: Forged device_meta from unknown sender followed by key_rotation signed by attacker
    const fakeMeta = await makeMetaPacket({
      opId: 'op-f1-unknown-sender',
      senderDeviceId: attackerId,
      name: 'Evil Relay Device',
      signPub: attacker.signPublicJwk,
      ecdhPub: attacker.ecdhPublicJwk,
      signingPriv: attacker.signPrivateKey,
      hlcOffset: 10,
    });
    const fakeNewKey = await generateSyncGroupKey();
    const fakeBundle = await wrapSyncKeyForEpochRotation({
      newSyncKey: fakeNewKey,
      peerIdentityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
      fromDeviceId: attackerId,
      toDeviceId: devA.state!.deviceId,
      newKeyEpoch: 2,
    });
    const fakeRotSig = await signKeyRotationPayload({
      privateKey: attacker.signPrivateKey,
      fields: {
        groupId,
        senderDeviceId: attackerId,
        opId: 'op-f1-evil-rot',
        deviceSeq: 811,
        hlc: `${String(clockMs + 11).padStart(13, '0')}-00001-${attackerId}`,
        oldKeyEpoch: 1,
        newKeyEpoch: 2,
        bundles: { [devA.state!.deviceId]: fakeBundle },
      },
    });
    const fakeRotPkt = await encryptSyncPayload({
      payload: {
        opId: 'op-f1-evil-rot',
        senderDeviceId: attackerId,
        deviceSeq: 811,
        hlc: `${String(clockMs + 11).padStart(13, '0')}-00001-${attackerId}`,
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'upsert',
        data: {
          groupId,
          oldKeyEpoch: 1,
          newKeyEpoch: 2,
          bundles: { [devA.state!.deviceId]: fakeBundle },
          signature: fakeRotSig,
        },
      },
      syncKey: syncKeyV1,
      groupId,
      keyEpoch: 1,
    });

    // Attack 2: Attempted replacement of known peer C's signing public key
    const replaceSignPkt = await makeMetaPacket({
      opId: 'op-f1-replace-sign',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C Hijack',
      signPub: attacker.signPublicJwk,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: attacker.signPrivateKey,
      hlcOffset: 20,
    });

    // Attack 3: Attempted replacement of known peer C's ECDH public key (even validly signed by C!)
    const replaceEcdhPkt = await makeMetaPacket({
      opId: 'op-f1-replace-ecdh',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C ECDH Swap',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: attacker.ecdhPublicJwk,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 30,
    });

    // Attack 4: Forged roster entry without rosterSig
    const baseRoster = [
      {
        deviceId: devA.state!.deviceId,
        name: devA.state!.deviceName,
        identitySignPubJwk: devA.state!.identitySignPublicJwk!,
        identityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
      },
      {
        deviceId: devC.state!.deviceId,
        name: 'Tablet C',
        identitySignPubJwk: devC.state!.identitySignPublicJwk!,
        identityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
      },
      {
        deviceId: attackerId,
        name: 'Injected Peer',
        identitySignPubJwk: attacker.signPublicJwk,
        identityEcdhPubJwk: attacker.ecdhPublicJwk,
      },
    ];
    const missingRosterSigPkt = await makeMetaPacket({
      opId: 'op-f1-no-roster-sig',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 40,
      roster: baseRoster,
      rosterSigOverride: null,
    });

    // Attack 5: Invalid rosterSig (signed by attacker instead of C)
    const badRosterSigPkt = await makeMetaPacket({
      opId: 'op-f1-bad-roster-sig',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 50,
      roster: baseRoster,
      rosterSigningPriv: attacker.signPrivateKey,
    });

    // Attack 5b: Legacy unsigned device_meta
    const unsignedMetaPkt = await makeMetaPacket({
      opId: 'op-f1-unsigned-meta',
      senderDeviceId: devC.state!.deviceId,
      name: 'Unsigned Name Override',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: null,
      hlcOffset: 60,
    });

    // Attack 5c (M1): Modified roster contents after signing invalidate rosterSig
    const legitRosterForTamper = baseRoster;
    const validRosterSigForTamper = await signDeviceRosterPayload({
      privateKey: devC.state!.identitySignPrivateKey!,
      fields: {
        groupId,
        issuerDeviceId: devC.state!.deviceId,
        roster: legitRosterForTamper,
        rosterTimestampMs: clockMs + 62,
        rosterNonce: 'rn-op-f1-tampered-roster',
      },
    });
    const tamperedRoster = legitRosterForTamper.map((e) =>
      e.deviceId === attackerId ? { ...e, name: 'Tampered Evil Name' } : e
    );
    const tamperedRosterPkt = await makeMetaPacket({
      opId: 'op-f1-tampered-roster',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 62,
      roster: tamperedRoster,
      rosterSigOverride: validRosterSigForTamper,
      rosterTimestampMs: clockMs + 62,
      rosterNonce: 'rn-op-f1-tampered-roster',
    });

    // Attack 5d (M1): Roster signed for a DIFFERENT groupId rejected
    const wrongGroupRosterSig = await signDeviceRosterPayload({
      privateKey: devC.state!.identitySignPrivateKey!,
      fields: {
        groupId: 'grp-wrong-m1-9999',
        issuerDeviceId: devC.state!.deviceId,
        roster: baseRoster,
        rosterTimestampMs: clockMs + 64,
        rosterNonce: 'rn-op-f1-wrong-group-roster',
      },
    });
    const wrongGroupRosterPkt = await makeMetaPacket({
      opId: 'op-f1-wrong-group-roster',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 64,
      roster: baseRoster,
      rosterSigOverride: wrongGroupRosterSig,
      rosterTimestampMs: clockMs + 64,
      rosterNonce: 'rn-op-f1-wrong-group-roster',
    });

    // Attack 9: Revoked device B metadata replay (validly signed by B before revocation)
    const revokedReplayPkt = await makeMetaPacket({
      opId: 'op-f1-revoked-replay',
      senderDeviceId: devB.state!.deviceId,
      name: 'Phone B Resurrected',
      signPub: devB.state!.identitySignPublicJwk!,
      ecdhPub: devB.state!.identityEcdhPublicJwk!,
      signingPriv: devB.state!.identitySignPrivateKey!,
      hlcOffset: 70,
    });

    // Attack 10b: Malicious relay replays stale roster missing recipient A & same-batch fakeMeta+fakeRotPkt
    const staleRosterMissingA = await makeMetaPacket({
      opId: 'op-f1-stale-roster-no-a',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 80,
      roster: [
        {
          deviceId: devC.state!.deviceId,
          name: 'Tablet C',
          identitySignPubJwk: devC.state!.identitySignPublicJwk!,
          identityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
        },
        {
          deviceId: attackerId,
          name: 'Injected Peer',
          identitySignPubJwk: attacker.signPublicJwk,
          identityEcdhPubJwk: attacker.ecdhPublicJwk,
        },
      ],
    });
    const conflictingRosterPkt = await makeMetaPacket({
      opId: 'op-f1-conflict-roster',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 90,
      roster: [
        {
          deviceId: devA.state!.deviceId,
          name: devA.state!.deviceName,
          identitySignPubJwk: attacker.signPublicJwk, // conflicts with local A!
          identityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
        },
        {
          deviceId: devC.state!.deviceId,
          name: 'Tablet C',
          identitySignPubJwk: devC.state!.identitySignPublicJwk!,
          identityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
        },
      ],
    });

    for (const pkt of [
      fakeMeta,
      fakeRotPkt,
      replaceSignPkt,
      replaceEcdhPkt,
      missingRosterSigPkt,
      badRosterSigPkt,
      unsignedMetaPkt,
      tamperedRosterPkt,
      wrongGroupRosterPkt,
      revokedReplayPkt,
      staleRosterMissingA,
      conflictingRosterPkt,
    ]) {
      queuedPackets = [pkt];
      ackedIds.length = 0;
      const res = await devAMal.engine.syncNow();
      expect(res.rotatedToEpoch, pkt.packetId).toBeUndefined();
      expect(ackedIds, pkt.packetId).not.toContain(pkt.packetId);
      expect(devAMal.appliedOps.has(pkt.packetId), pkt.packetId).toBe(false);
    }

    // Same-batch combo attack (fakeMeta + fakeRotPkt delivered together) MUST fail closed
    queuedPackets = [fakeMeta, fakeRotPkt];
    ackedIds.length = 0;
    const comboRes = await devAMal.engine.syncNow();
    expect(comboRes.rotatedToEpoch).toBeUndefined();
    expect(ackedIds).toHaveLength(0);
    expect(devAMal.devices.has(attackerId)).toBe(false);

    // Verify all pinned identities and names remain completely unpoisoned
    expect(devAMal.state?.keyEpoch).toBe(1);
    expect(devAMal.devices.has(attackerId)).toBe(false);
    expect(devAMal.devices.get(devA.state!.deviceId)?.identitySignPubJwk.x).toBe(origASignX);
    expect(devAMal.devices.get(devC.state!.deviceId)?.identitySignPubJwk.x).toBe(origCSignX);
    expect(devAMal.devices.get(devC.state!.deviceId)?.identityEcdhPubJwk.x).toBe(origCEcdhX);
    expect(devAMal.devices.get(devC.state!.deviceId)?.name).toBe('Tablet C');
    expect(devAMal.devices.get(devB.state!.deviceId)?.name).toBe('Phone B');
    expect(devAMal.devices.get(devB.state!.deviceId)?.revokedAt).toBeDefined();

    // Test 6: Legitimate authenticated device_meta from C updates display name cleanly & is ACKed
    const legitRenamePkt = await makeMetaPacket({
      opId: 'op-f1-legit-rename',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C Renamed',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 200,
    });
    queuedPackets = [legitRenamePkt];
    ackedIds.length = 0;
    await devAMal.engine.syncNow();
    expect(ackedIds).toContain('op-f1-legit-rename');
    expect(devAMal.devices.get(devC.state!.deviceId)?.name).toBe('Tablet C Renamed');
    expect(devAMal.devices.get(devC.state!.deviceId)?.identityEcdhPubJwk.x).toBe(origCEcdhX);

    // Test 7b: Out-of-order batch deferral (D's signed device_meta appears BEFORE A's signed roster introducing D)
    const devDKeys = await generateDeviceIdentityKeys();
    const devDId = 'dev-d-deferred-0001';
    const dMetaPkt = await makeMetaPacket({
      opId: 'op-f1-d-deferred',
      senderDeviceId: devDId,
      name: 'E-Reader D',
      signPub: devDKeys.signPublicJwk,
      ecdhPub: devDKeys.ecdhPublicJwk,
      signingPriv: devDKeys.signPrivateKey,
      hlcOffset: 250,
    });
    const rosterWithD = [
      {
        deviceId: devA.state!.deviceId,
        name: devA.state!.deviceName,
        identitySignPubJwk: devA.state!.identitySignPublicJwk!,
        identityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
      },
      {
        deviceId: devC.state!.deviceId,
        name: 'Tablet C Renamed',
        identitySignPubJwk: devC.state!.identitySignPublicJwk!,
        identityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
      },
      {
        deviceId: devDId,
        name: 'Paired Device',
        identitySignPubJwk: devDKeys.signPublicJwk,
        identityEcdhPubJwk: devDKeys.ecdhPublicJwk,
      },
    ];
    const aRosterForD = await makeMetaPacket({
      opId: 'op-f1-a-roster-d',
      senderDeviceId: devC.state!.deviceId,
      name: 'Tablet C Renamed',
      signPub: devC.state!.identitySignPublicJwk!,
      ecdhPub: devC.state!.identityEcdhPublicJwk!,
      signingPriv: devC.state!.identitySignPrivateKey!,
      hlcOffset: 240,
      roster: rosterWithD,
    });
    queuedPackets = [dMetaPkt, aRosterForD];
    ackedIds.length = 0;
    await devAMal.engine.syncNow();
    expect(ackedIds).toContain('op-f1-a-roster-d');
    expect(ackedIds).toContain('op-f1-d-deferred');
    expect(devAMal.devices.get(devDId)?.name).toBe('E-Reader D');
    expect(devAMal.devices.get(devDId)?.identitySignPubJwk.x).toBe(devDKeys.signPublicJwk.x);
    expect(devAMal.devices.get(devDId)?.identityEcdhPubJwk.x).toBe(devDKeys.ecdhPublicJwk.x);

    // Test 8: Legitimate revocation & epoch rotation after F1 changes (A revokes B -> C decrypts epoch-2 data!)
    const rot = await devA.engine.revokeDevice(devB.state!.deviceId);
    expect(rot.newKeyEpoch).toBe(2);
    const cAfterRot = await devC.engine.syncNow();
    expect(cAfterRot.rotatedToEpoch).toBe(2);
    expect(devC.state?.keyEpoch).toBe(2);
  });

  it('M10: handles offline rotation within retention, enters re_pair_required after expired rotation, refuses stale/unconfirmed recovery, and recovers only after valid rotation + confirmed snapshot_request', async () => {
    // Part A: Within 30-day retention window, offline device receives rotation and recovers normally
    const devA1 = createFakeDevice({ name: 'Laptop A1', fetchImpl: relayFetch, now: () => clockMs });
    const devB1 = createFakeDevice({ name: 'Phone B1', fetchImpl: relayFetch, now: () => clockMs });
    const devC1 = createFakeDevice({ name: 'Tablet C1', fetchImpl: relayFetch, now: () => clockMs });
    await pairNodes(devA1, devB1, advance);
    await pairNodes(devA1, devC1, advance);
    await devB1.engine.syncNow();
    await devC1.engine.syncNow();

    await devA1.engine.revokeDevice(devB1.state!.deviceId);
    advance(10 * 24 * 60 * 60 * 1000); // 10 days < 30-day retention TTL
    const c1Back = await devC1.engine.syncNow();
    expect(c1Back.rotatedToEpoch).toBe(2);
    expect(c1Back.repairRequired).toBeFalsy();
    expect((await devC1.engine.getStatusSnapshot()).status).toBe('synced');

    // Part B: Offline > 30 days WITH missed key rotation -> re_pair_required, no old-epoch pushes, retention_gap_at preserved
    let pushCalls = 0;
    let ackClearCalls = 0;
    let overridePullHit = 0;
    let overridePull: ((pathname: string) => Response | null) | null = null;
    let overridePush: ((bodyStr: string) => Response | null) | null = null;
    const trackedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      const method = init?.method ?? 'GET';
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (pathname === '/v1/sync/pull' && method === 'GET' && overridePull) {
        const res = overridePull(pathname);
        if (res) {
          overridePullHit += 1;
          return res;
        }
      }
      if (pathname === '/v1/sync/push' && method === 'POST') {
        pushCalls += 1;
        if (overridePush) {
          const res = overridePush(bodyStr);
          if (res) return res;
        }
      }
      if (pathname === '/v1/sync/ack' && method === 'POST' && bodyStr) {
        const parsed = JSON.parse(bodyStr) as { clearRetentionGap?: boolean };
        if (parsed.clearRetentionGap) ackClearCalls += 1;
      }
      return relayFetch(input, init);
    };

    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Phone B', fetchImpl: relayFetch, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Tablet C', fetchImpl: trackedFetch, now: () => clockMs });

    const bookC = makeBook('book-c-safe', BOOK_SHA);
    bookC.personalNotes = 'Local note that MUST survive recovery';
    devC.books.set(bookC.id, bookC);
    devC.bookFiles.set(bookC.id, 'BIN_C_LOCAL_SAFE');
    devC.bookmarks.set('bm-c-safe', {
      id: 'bm-c-safe',
      bookId: bookC.id,
      title: 'Safe Bookmark',
      location: { percentage: 42, cfi: 'epubcfi(/6/24!/4/2:0)' },
      createdAt: clockMs,
    });
    devC.highlights.set('hl-c-safe', {
      id: 'hl-c-safe',
      bookId: bookC.id,
      quote: 'Passage to preserve across re-pair',
      note: 'Important local annotation',
      color: 'amber',
      createdAt: clockMs,
      updatedAt: clockMs,
      locationLabel: 'Ch 12',
      percentage: 42,
    });

    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devC, advance);
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    const oldCSyncKey = devC.state!.syncKey!;
    const groupId = devA.state!.groupId!;
    // Queue an offline edit on C before A rotates epoch
    await devC.driver.enqueueLocalOps(
      [createBookProgressSyncOp(bookC, { percentage: 45, cfi: 'epubcfi(/6/26!/4/2:0)' })!],
      clockMs
    );

    // A revokes B (epoch 1 -> 2), then >30d passes and cleanup expires the rotation packet & flags retention_gap_at on C
    const rotInfo = await devA.engine.revokeDevice(devB.state!.deviceId);
    expect(rotInfo.newKeyEpoch).toBe(2);
    const epoch2SyncKey = devA.state!.syncKey!;

    advance(PACKET_RETENTION_TTL_MS + 60_000);
    await runCleanup(env, clockMs);

    const cGapRowBefore = harness.raw
      .prepare('SELECT retention_gap_at FROM devices WHERE device_id = ?')
      .get(devC.state!.deviceId) as { retention_gap_at: number | null };
    expect(cGapRowBefore.retention_gap_at).not.toBeNull();

    // First sync attempt by C: detects serverEpoch 2 > localEpoch 1 with no rotation packet
    pushCalls = 0;
    ackClearCalls = 0;
    const repairRes1 = await devC.engine.syncNow();
    expect(repairRes1.repairRequired).toBe(true);
    expect(repairRes1.retentionGapTriggered).toBe(true);
    expect(pushCalls).toBe(0);
    expect(ackClearCalls).toBe(0);

    const snap1 = await devC.engine.getStatusSnapshot();
    expect(snap1.status).toBe('re_pair_required');
    expect(snap1.repairRequired).toBe(true);
    expect(snap1.repairReason).toBe('Re-pair required to resume sync');
    expect(devC.state?.lastKnownServerEpoch).toBe(2);

    // Repeat syncNow() MUST NOT retry impossible old-epoch pushes or clear retention_gap_at
    const repairRes2 = await devC.engine.syncNow();
    expect(repairRes2.repairRequired).toBe(true);
    expect(pushCalls).toBe(0);
    expect(ackClearCalls).toBe(0);
    expect(
      (
        harness.raw
          .prepare('SELECT retention_gap_at FROM devices WHERE device_id = ?')
          .get(devC.state!.deviceId) as { retention_gap_at: number | null }
      ).retention_gap_at
    ).not.toBeNull();

    // All local books, binaries, notes, bookmarks, highlights & pending outbox survive untouched
    expect(devC.books.get('book-c-safe')?.personalNotes).toBe('Local note that MUST survive recovery');
    expect(devC.bookFiles.get('book-c-safe')).toBe('BIN_C_LOCAL_SAFE');
    expect(devC.bookmarks.has('bm-c-safe')).toBe(true);
    expect(devC.highlights.has('hl-c-safe')).toBe(true);
    expect(devC.outbox.size).toBeGreaterThan(0);

    // Stale pull response claiming older currentKeyEpoch: 1 MUST NOT clear repairRequired
    overridePullHit = 0;
    overridePull = () =>
      new Response(
        JSON.stringify({
          packets: [],
          hasMore: false,
          retentionGap: false,
          currentKeyEpoch: 1,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const stalePullRes = await devC.engine.syncNow();
    overridePull = null;
    expect(overridePullHit).toBe(1);
    expect(stalePullRes.repairRequired).toBe(true);
    expect((await devC.engine.getStatusSnapshot()).status).toBe('re_pair_required');
    expect(pushCalls).toBe(0);
    expect(ackClearCalls).toBe(0);

    // Part C: Unaccepted snapshot_request (e.g. rejected or omitted from acceptedOpIds) MUST NOT clear retention_gap_at
    const devD = createFakeDevice({ name: 'Reader D', fetchImpl: trackedFetch, now: () => clockMs });
    await pairNodes(devA, devD, advance);
    await devD.engine.syncNow();
    // Flag retention_gap_at on D at current matching epoch 2
    harness.raw
      .prepare('UPDATE devices SET retention_gap_at = ? WHERE device_id = ?')
      .run(clockMs - 5000, devD.state!.deviceId);
    ackClearCalls = 0;
    pushCalls = 0;
    overridePush = (bodyStr) => {
      const parsed = JSON.parse(bodyStr) as { packets: Array<{ packetId: string }> };
      return new Response(
        JSON.stringify({
          acceptedOpIds: [],
          rejectedOpIds: parsed.packets.map((p) => ({ opId: p.packetId, reason: 'stale_key_epoch' })),
          currentKeyEpoch: 2,
          deliveredTo: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const rejectedSnapRes = await devD.engine.syncNow();
    overridePush = null;
    expect(rejectedSnapRes.retentionGapTriggered).toBe(true);
    expect(ackClearCalls).toBe(0);
    expect((await devD.engine.getStatusSnapshot()).status).toBe('error');
    expect(
      (
        harness.raw
          .prepare('SELECT retention_gap_at FROM devices WHERE device_id = ?')
          .get(devD.state!.deviceId) as { retention_gap_at: number | null }
      ).retention_gap_at
    ).not.toBeNull();

    // Part D: Recovery succeeds ONLY once valid signed key_rotation advances C to epoch 2 AND server confirms snapshot_request!
    const validBundleForC = await wrapSyncKeyForEpochRotation({
      newSyncKey: epoch2SyncKey,
      peerIdentityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
      fromDeviceId: devA.state!.deviceId,
      toDeviceId: devC.state!.deviceId,
      newKeyEpoch: 2,
    });
    const rotOpId = `op-m10-recover-${crypto.randomUUID()}`;
    const rotHlc = `${String(clockMs).padStart(13, '0')}-00001-${devA.state!.deviceId}`;
    const rotFields = {
      groupId,
      senderDeviceId: devA.state!.deviceId,
      opId: rotOpId,
      deviceSeq: 950,
      hlc: rotHlc,
      oldKeyEpoch: 1,
      newKeyEpoch: 2,
      bundles: { [devC.state!.deviceId]: validBundleForC },
    };
    const rotSig = await signKeyRotationPayload({
      privateKey: devA.state!.identitySignPrivateKey!,
      fields: rotFields,
    });
    const validRotPkt = await encryptSyncPayload({
      payload: {
        opId: rotOpId,
        senderDeviceId: devA.state!.deviceId,
        deviceSeq: 950,
        hlc: rotHlc,
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'upsert',
        data: {
          groupId,
          oldKeyEpoch: 1,
          newKeyEpoch: 2,
          bundles: rotFields.bundles,
          signature: rotSig,
        },
      },
      syncKey: oldCSyncKey,
      groupId,
      keyEpoch: 1,
    });

    let servedRotation = false;
    overridePullHit = 0;
    overridePull = () => {
      if (servedRotation) return null;
      servedRotation = true;
      return new Response(
        JSON.stringify({
          packets: [validRotPkt],
          hasMore: false,
          retentionGap: true,
          currentKeyEpoch: 2,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    ackClearCalls = 0;
    pushCalls = 0;
    const recoveredRes = await devC.engine.syncNow();
    overridePull = null;
    expect(overridePullHit).toBe(1);
    expect(recoveredRes.rotatedToEpoch).toBe(2);
    expect(recoveredRes.repairRequired).toBeFalsy();
    expect(pushCalls).toBeGreaterThanOrEqual(1);
    expect(ackClearCalls).toBe(1);
    const snapAfter = await devC.engine.getStatusSnapshot();
    expect(snapAfter.status).toBe('synced');
    expect(snapAfter.repairRequired).toBe(false);
    expect(snapAfter.repairReason).toBeUndefined();
    expect(snapAfter.keyEpoch).toBe(2);
    expect(
      (
        harness.raw
          .prepare('SELECT retention_gap_at FROM devices WHERE device_id = ?')
          .get(devC.state!.deviceId) as { retention_gap_at: number | null }
      ).retention_gap_at
    ).toBeNull();
    expect(devC.books.get('book-c-safe')?.personalNotes).toBe('Local note that MUST survive recovery');
    expect(devC.bookFiles.get('book-c-safe')).toBe('BIN_C_LOCAL_SAFE');
  });

  it('M11: enforces verified permanent ECDH keys, skips unconfirmed/untagged peers during rotation, rejects ephemeral/invalid/revoked confirmation, and allows one-time immutable registration', async () => {
    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Verified B', fetchImpl: relayFetch, now: () => clockMs });
    const devUnconf = createFakeDevice({ name: 'Unconfirmed C', fetchImpl: relayFetch, now: () => clockMs });
    const devUntagged = createFakeDevice({ name: 'Legacy U', fetchImpl: relayFetch, now: () => clockMs });
    const devRevTarget = createFakeDevice({ name: 'ToRevoke R', fetchImpl: relayFetch, now: () => clockMs });

    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devUnconf, advance);
    await pairNodes(devA, devUntagged, advance);
    await pairNodes(devA, devRevTarget, advance);

    // Normal Pairing v2 records verified permanent ECDH keys
    const bOnA = devA.devices.get(devB.state!.deviceId)!;
    expect(bOnA.identityEcdhVerified).toBe(true);
    expect(bOnA.identityEcdhSource).toBe('pairing_v2');
    expect(bOnA.identityEcdhPubJwk.x).toBe(devB.state!.identityEcdhPublicJwk!.x);
    expect(devB.devices.get(devA.state!.deviceId)?.identityEcdhVerified).toBe(true);
    expect(devB.devices.get(devA.state!.deviceId)?.identityEcdhSource).toBe('pairing_v2');

    // Simulate an unconfirmed peer holding an ephemeral pairing ECDH key AND an untagged legacy peer on A
    const ephUnconf = await generateEphemeralEcdhKeyPair();
    const unconfRecord = devA.devices.get(devUnconf.state!.deviceId)!;
    devA.devices.set(unconfRecord.deviceId, {
      ...unconfRecord,
      identityEcdhPubJwk: ephUnconf.publicJwk,
      ephemeralPairingEcdhJwk: ephUnconf.publicJwk,
      identityEcdhVerified: false,
      identityEcdhSource: undefined,
    });
    const untaggedRecord = devA.devices.get(devUntagged.state!.deviceId)!;
    devA.devices.set(untaggedRecord.deviceId, {
      ...untaggedRecord,
      identityEcdhVerified: undefined,
      identityEcdhSource: undefined,
    });

    const oldSyncKey = devA.state!.syncKey!;
    const groupId = devA.state!.groupId!;
    pushedBodies.length = 0;

    // A revokes devRevTarget: wraps ONLY for verified peer B; skips unconfirmed C & untagged U!
    const rot = await devA.engine.revokeDevice(devRevTarget.state!.deviceId);
    expect(rot.newKeyEpoch).toBe(2);
    expect(rot.deferredKeyPeerIds).toContain(unconfRecord.deviceId);
    expect(rot.deferredKeyPeerIds).toContain(untaggedRecord.deviceId);
    expect(rot.deferredKeyPeerIds).not.toContain(bOnA.deviceId);
    expect(devA.devices.get(unconfRecord.deviceId)?.rotationDeferredAtEpoch).toBe(2);
    expect(devA.devices.get(untaggedRecord.deviceId)?.rotationDeferredAtEpoch).toBe(2);

    // Inspect wire key_rotation packet: strictly excludes unconfirmed/ephemeral and untagged peers!
    const rotPushJson = JSON.parse(pushedBodies[pushedBodies.length - 1]) as {
      packets: EncryptedSyncPacket[];
    };
    const rotPkt = rotPushJson.packets[0];
    const rotPayload = await decryptSyncPayload({
      packet: rotPkt,
      syncKey: oldSyncKey,
      expectedGroupId: groupId,
    });
    const bundles = rotPayload.data!.bundles as Record<string, WrappedKeyBundle>;
    expect(Object.keys(bundles)).toEqual([bOnA.deviceId]);
    expect(bundles[unconfRecord.deviceId]).toBeUndefined();
    expect(bundles[untaggedRecord.deviceId]).toBeUndefined();

    // Test one-time permanent ECDH registration rules via signed device_meta on an isolated node
    let queuedPackets: EncryptedSyncPacket[] = [];
    const ackedIds: string[] = [];
    const malRelayFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sync/pull') {
        return new Response(
          JSON.stringify({
            packets: queuedPackets,
            hasMore: false,
            retentionGap: false,
            currentKeyEpoch: 2,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/v1/sync/ack') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { packetIds?: string[] };
        ackedIds.push(...(parsed.packetIds ?? []));
        return new Response(
          JSON.stringify({ ackedCount: parsed.packetIds?.length ?? 0, deletedPacketsCount: 0 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return relayFetch(input, init);
    };

    const devATest = createFakeDevice({ name: 'Laptop A Test', fetchImpl: malRelayFetch, now: () => clockMs });
    devATest.state = { ...devA.state! };
    for (const [k, v] of devA.devices.entries()) devATest.devices.set(k, { ...v });

    const makePeerMeta = async (opts: {
      opId: string;
      ecdhPub: JsonWebKey;
      signingPriv: CryptoKey | null;
      hlcOffset: number;
    }): Promise<EncryptedSyncPacket> => {
      const hlc = `${String(clockMs + opts.hlcOffset).padStart(13, '0')}-00001-${unconfRecord.deviceId}`;
      const deviceSeq = 700 + opts.hlcOffset;
      const metaSig = opts.signingPriv
        ? await signDeviceMetaPayload({
            privateKey: opts.signingPriv,
            fields: {
              groupId,
              senderDeviceId: unconfRecord.deviceId,
              opId: opts.opId,
              deviceSeq,
              hlc,
              name: 'Unconfirmed C',
              identitySignPubJwk: devUnconf.state!.identitySignPublicJwk!,
              identityEcdhPubJwk: opts.ecdhPub,
            },
          })
        : undefined;
      return encryptSyncPayload({
        payload: {
          opId: opts.opId,
          senderDeviceId: unconfRecord.deviceId,
          deviceSeq,
          hlc,
          entityType: 'device_meta',
          entityId: unconfRecord.deviceId,
          action: 'upsert',
          data: {
            deviceMetaVersion: PAIRING_PROTOCOL_VERSION,
            groupId,
            deviceId: unconfRecord.deviceId,
            name: 'Unconfirmed C',
            identitySignPubJwk: devUnconf.state!.identitySignPublicJwk!,
            identityEcdhPubJwk: opts.ecdhPub,
            ...(metaSig ? { metaSig } : {}),
          },
        },
        syncKey: devA.state!.syncKey!,
        groupId,
        keyEpoch: 2,
      });
    };

    const otherKeys = await generateDeviceIdentityKeys();

    // 1. Reusing recorded ephemeral pairing ECDH key MUST be rejected
    const ephReusePkt = await makePeerMeta({
      opId: 'op-m11-eph-reuse',
      ecdhPub: ephUnconf.publicJwk,
      signingPriv: devUnconf.state!.identitySignPrivateKey!,
      hlcOffset: 10,
    });
    // 2. Invalid signature with real permanent key MUST be rejected
    const badSigPkt = await makePeerMeta({
      opId: 'op-m11-bad-sig',
      ecdhPub: devUnconf.state!.identityEcdhPublicJwk!,
      signingPriv: otherKeys.signPrivateKey,
      hlcOffset: 20,
    });
    for (const pkt of [ephReusePkt, badSigPkt]) {
      queuedPackets = [pkt];
      ackedIds.length = 0;
      await devATest.engine.syncNow();
      expect(ackedIds, pkt.packetId).not.toContain(pkt.packetId);
      expect(devATest.devices.get(unconfRecord.deviceId)?.identityEcdhVerified, pkt.packetId).toBe(false);
    }

    // 3. Revoked unconfirmed peer sending validly signed permanent key MUST be rejected
    const devARevokedTest = createFakeDevice({ name: 'Laptop A Rev', fetchImpl: malRelayFetch, now: () => clockMs });
    devARevokedTest.state = { ...devA.state! };
    for (const [k, v] of devA.devices.entries()) devARevokedTest.devices.set(k, { ...v });
    devARevokedTest.devices.set(unconfRecord.deviceId, {
      ...devA.devices.get(unconfRecord.deviceId)!,
      revokedAt: clockMs,
    });
    const validPermPkt = await makePeerMeta({
      opId: 'op-m11-valid-perm',
      ecdhPub: devUnconf.state!.identityEcdhPublicJwk!,
      signingPriv: devUnconf.state!.identitySignPrivateKey!,
      hlcOffset: 30,
    });
    queuedPackets = [validPermPkt];
    ackedIds.length = 0;
    await devARevokedTest.engine.syncNow();
    expect(ackedIds).not.toContain('op-m11-valid-perm');
    expect(devARevokedTest.devices.get(unconfRecord.deviceId)?.identityEcdhVerified).toBe(false);

    // 4. Active unconfirmed peer registering distinct permanent ECDH key via valid metaSig succeeds ONCE
    queuedPackets = [validPermPkt];
    ackedIds.length = 0;
    await devATest.engine.syncNow();
    expect(ackedIds).toContain('op-m11-valid-perm');
    const confirmedPeer = devATest.devices.get(unconfRecord.deviceId)!;
    expect(confirmedPeer.identityEcdhVerified).toBe(true);
    expect(confirmedPeer.identityEcdhSource).toBe('signed_device_meta');
    expect(confirmedPeer.identityEcdhPubJwk.x).toBe(devUnconf.state!.identityEcdhPublicJwk!.x);

    // 5. Subsequent attempt to replace the now-verified permanent ECDH key MUST fail closed (immutable)
    const replaceAfterConfirmPkt = await makePeerMeta({
      opId: 'op-m11-replace-after-confirm',
      ecdhPub: otherKeys.ecdhPublicJwk,
      signingPriv: devUnconf.state!.identitySignPrivateKey!,
      hlcOffset: 40,
    });
    queuedPackets = [replaceAfterConfirmPkt];
    ackedIds.length = 0;
    await devATest.engine.syncNow();
    expect(ackedIds).not.toContain('op-m11-replace-after-confirm');
    expect(devATest.devices.get(unconfRecord.deviceId)?.identityEcdhPubJwk.x).toBe(
      devUnconf.state!.identityEcdhPublicJwk!.x
    );

    // 6. Apply confirmed peer onto devA too and revoke devUntagged: wraps cleanly to devUnconf's permanent key!
    devA.devices.set(unconfRecord.deviceId, { ...confirmedPeer });
    pushedBodies.length = 0;
    const rot2 = await devA.engine.revokeDevice(untaggedRecord.deviceId);
    expect(rot2.newKeyEpoch).toBe(3);
    expect(rot2.deferredKeyPeerIds).toEqual([]);
    const rot2PushJson = JSON.parse(pushedBodies[pushedBodies.length - 1]) as {
      packets: EncryptedSyncPacket[];
    };
    const rot2Payload = await decryptSyncPayload({
      packet: rot2PushJson.packets[0],
      syncKey: devA.state!.previousSyncKeys![2]!,
      expectedGroupId: groupId,
    });
    const bundles2 = rot2Payload.data!.bundles as Record<string, WrappedKeyBundle>;
    expect(Object.keys(bundles2).sort()).toEqual([bOnA.deviceId, unconfRecord.deviceId].sort());
    const unwrappedByUnconf = await unwrapSyncKeyForEpochRotation({
      bundle: bundles2[unconfRecord.deviceId],
      myIdentityEcdhPrivateKey: devUnconf.state!.identityEcdhPrivateKey!,
      expectedFromDeviceId: devA.state!.deviceId,
      myDeviceId: unconfRecord.deviceId,
      expectedNewKeyEpoch: 3,
    });
    expect(unwrappedByUnconf).toBeDefined();

    // 7. When ALL remaining peers are unconfirmed/deferred, revokeDevice advances epoch safely with zero rotation packet!
    const devSoloA = createFakeDevice({ name: 'Solo A', fetchImpl: relayFetch, now: () => clockMs });
    const devSoloU = createFakeDevice({ name: 'Solo Unconf', fetchImpl: relayFetch, now: () => clockMs });
    const devSoloR = createFakeDevice({ name: 'Solo Rev', fetchImpl: relayFetch, now: () => clockMs });
    await pairNodes(devSoloA, devSoloU, advance);
    await pairNodes(devSoloA, devSoloR, advance);
    const ephSoloU = await generateEphemeralEcdhKeyPair();
    const soloURec = devSoloA.devices.get(devSoloU.state!.deviceId)!;
    devSoloA.devices.set(soloURec.deviceId, {
      ...soloURec,
      identityEcdhPubJwk: ephSoloU.publicJwk,
      ephemeralPairingEcdhJwk: ephSoloU.publicJwk,
      identityEcdhVerified: false,
      identityEcdhSource: undefined,
    });
    pushedBodies.length = 0;
    const rotAllDeferred = await devSoloA.engine.revokeDevice(devSoloR.state!.deviceId);
    expect(rotAllDeferred.newKeyEpoch).toBe(2);
    expect(rotAllDeferred.deferredKeyPeerIds).toEqual([soloURec.deviceId]);
    expect(pushedBodies).toHaveLength(0);
    expect(devSoloA.state?.keyEpoch).toBe(2);
  });

  it('Phase 2F (F1 extra, F4, F7, F8, M2, M6, F12, L17): verifies ACK-loss recovery, revocation partial-failure retry, already-paired join guard, key/appliedOps pruning, and conflict resolution on pending books', async () => {
    // --- F4: Already-paired joiner refuses claimPairingAsJoiner() without overwriting state ---
    const devA = createFakeDevice({ name: 'Laptop A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Phone B', fetchImpl: relayFetch, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Tablet C', fetchImpl: relayFetch, now: () => clockMs });
    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devC, advance);
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    const bOrigGroup = devB.state!.groupId!;
    await expect(
      devB.engine.claimPairingAsJoiner({
        serverUrl: RELAY_URL,
        code: 'K7M2-9P4R-3X8W',
        deviceName: 'Hijack',
      })
    ).rejects.toThrow(/already paired/i);
    expect(devB.state?.groupId).toBe(bOrigGroup);

    // --- F12: startPairingAsInitiator fails closed when groupId exists without syncKey ---
    const devBroken = createFakeDevice({ name: 'Broken D', fetchImpl: relayFetch, now: () => clockMs });
    await devBroken.engine.ensureInitialized();
    devBroken.state = { ...devBroken.state!, groupId: 'grp-corrupt-01', syncKey: undefined };
    await expect(
      devBroken.engine.startPairingAsInitiator({ serverUrl: RELAY_URL })
    ).rejects.toThrow(/missing group key/i);

    // --- F7 + F12: ACK-loss duplicate key_rotation recovery + strict rejection of non-upsert/multi-hop/forged dup ---
    const groupId = devA.state!.groupId!;
    const oldSyncKey = devA.state!.syncKey!;
    const rot2Key = await generateSyncGroupKey();
    const rot2Bundle = await wrapSyncKeyForEpochRotation({
      newSyncKey: rot2Key,
      peerIdentityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
      fromDeviceId: devA.state!.deviceId,
      toDeviceId: devC.state!.deviceId,
      newKeyEpoch: 2,
    });
    const rot2Fields = {
      groupId,
      senderDeviceId: devA.state!.deviceId,
      opId: 'op-f7-rot-2',
      deviceSeq: 500,
      hlc: `${String(clockMs + 10).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
      oldKeyEpoch: 1,
      newKeyEpoch: 2,
      bundles: { [devC.state!.deviceId]: rot2Bundle },
    };
    const rot2Sig = await signKeyRotationPayload({
      privateKey: devA.state!.identitySignPrivateKey!,
      fields: rot2Fields,
    });
    const rot2Pkt = await encryptSyncPayload({
      payload: {
        opId: rot2Fields.opId,
        senderDeviceId: rot2Fields.senderDeviceId,
        deviceSeq: rot2Fields.deviceSeq,
        hlc: rot2Fields.hlc,
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'upsert',
        data: { groupId, oldKeyEpoch: 1, newKeyEpoch: 2, bundles: rot2Fields.bundles, signature: rot2Sig },
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });
    const deleteRotPkt = await encryptSyncPayload({
      payload: {
        opId: 'op-f12-del-rot',
        senderDeviceId: devA.state!.deviceId,
        deviceSeq: 501,
        hlc: `${String(clockMs + 11).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'delete',
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });
    const jumpRotKey = await generateSyncGroupKey();
    const jumpBundle = await wrapSyncKeyForEpochRotation({
      newSyncKey: jumpRotKey,
      peerIdentityEcdhPubJwk: devC.state!.identityEcdhPublicJwk!,
      fromDeviceId: devA.state!.deviceId,
      toDeviceId: devC.state!.deviceId,
      newKeyEpoch: 3,
    });
    const jumpFields = {
      groupId,
      senderDeviceId: devA.state!.deviceId,
      opId: 'op-f12-jump-1-to-3',
      deviceSeq: 502,
      hlc: `${String(clockMs + 12).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
      oldKeyEpoch: 1,
      newKeyEpoch: 3,
      bundles: { [devC.state!.deviceId]: jumpBundle },
    };
    const jumpSig = await signKeyRotationPayload({
      privateKey: devA.state!.identitySignPrivateKey!,
      fields: jumpFields,
    });
    const jumpRotPkt = await encryptSyncPayload({
      payload: {
        opId: jumpFields.opId,
        senderDeviceId: jumpFields.senderDeviceId,
        deviceSeq: jumpFields.deviceSeq,
        hlc: jumpFields.hlc,
        entityType: 'key_rotation',
        entityId: 'epoch-3',
        action: 'upsert',
        data: { groupId, oldKeyEpoch: 1, newKeyEpoch: 3, bundles: jumpFields.bundles, signature: jumpSig },
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });

    // Extra F1 checks: malformed metaSig, mismatched data.groupId, mismatched data.deviceId, device_meta delete, roster with revoked peer
    const bOnC = devC.devices.get(devB.state!.deviceId)!;
    const malMetaBadGroup = await encryptSyncPayload({
      payload: {
        opId: 'op-f1x-bad-group',
        senderDeviceId: devA.state!.deviceId,
        deviceSeq: 503,
        hlc: `${String(clockMs + 13).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
        entityType: 'device_meta',
        entityId: devA.state!.deviceId,
        action: 'upsert',
        data: {
          deviceMetaVersion: PAIRING_PROTOCOL_VERSION,
          groupId: 'grp-wrong',
          deviceId: devA.state!.deviceId,
          name: 'Spoof',
          identitySignPubJwk: devA.state!.identitySignPublicJwk!,
          identityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
          metaSig: '!!!bad-base64!!!',
        },
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });
    const delMetaPkt = await encryptSyncPayload({
      payload: {
        opId: 'op-f1x-del-meta',
        senderDeviceId: devA.state!.deviceId,
        deviceSeq: 504,
        hlc: `${String(clockMs + 14).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
        entityType: 'device_meta',
        entityId: devA.state!.deviceId,
        action: 'delete',
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });

    let queueC: EncryptedSyncPacket[] = [deleteRotPkt, jumpRotPkt, malMetaBadGroup, delMetaPkt, rot2Pkt];
    let dropAck = true;
    const ackedC: string[] = [];
    const f7Fetch: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      if (p === '/v1/sync/pull') {
        return new Response(
          JSON.stringify({ packets: queueC, hasMore: false, retentionGap: false, currentKeyEpoch: 2 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (p === '/v1/sync/ack') {
        if (dropAck) {
          dropAck = false;
          return new Response(JSON.stringify({ error: 'network_drop' }), { status: 503 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { packetIds?: string[] };
        ackedC.push(...(parsed.packetIds ?? []));
        return new Response(JSON.stringify({ ackedCount: parsed.packetIds?.length ?? 0, deletedPacketsCount: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return relayFetch(input, init);
    };

    const devCF7 = createFakeDevice({ name: 'Tablet C F7', fetchImpl: f7Fetch, now: () => clockMs });
    devCF7.state = { ...devC.state! };
    for (const [k, v] of devC.devices.entries()) devCF7.devices.set(k, { ...v });
    devCF7.devices.set(bOnC.deviceId, { ...bOnC, revokedAt: clockMs });

    // First sync commits epoch 2 rotation, then ACK drops with 503; delete/jump/malformed packets rejected
    await expect(devCF7.engine.syncNow()).rejects.toThrow();
    expect(devCF7.state?.keyEpoch).toBe(2);
    expect(devCF7.appliedOps.has('op-f7-rot-2')).toBe(true);
    expect(devCF7.appliedOps.has('op-f12-del-rot')).toBe(false);
    expect(devCF7.appliedOps.has('op-f12-jump-1-to-3')).toBe(false);
    expect(devCF7.appliedOps.has('op-f1x-bad-group')).toBe(false);
    expect(devCF7.appliedOps.has('op-f1x-del-meta')).toBe(false);

    // Retry redelivers exact rot2Pkt -> verified against syncAppliedOps + pinned unrevoked sender -> ACKed!
    queueC = [rot2Pkt];
    ackedC.length = 0;
    await devCF7.engine.syncNow();
    expect(ackedC).toContain('op-f7-rot-2');
    expect(devCF7.state?.keyEpoch).toBe(2);

    // Forged duplicate reusing op-f7-rot-2 with tampered signature MUST NOT be ACKed
    const forgedDupPkt = await encryptSyncPayload({
      payload: {
        opId: rot2Fields.opId,
        senderDeviceId: rot2Fields.senderDeviceId,
        deviceSeq: rot2Fields.deviceSeq,
        hlc: rot2Fields.hlc,
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'upsert',
        data: { groupId, oldKeyEpoch: 1, newKeyEpoch: 2, bundles: rot2Fields.bundles, signature: bytesToBase64(new Uint8Array(64)) },
      },
      syncKey: oldSyncKey,
      groupId,
      keyEpoch: 1,
    });
    queueC = [forgedDupPkt];
    ackedC.length = 0;
    await devCF7.engine.syncNow();
    expect(ackedC).not.toContain('op-f7-rot-2');

    // Exact rot2Pkt after sender A is revoked locally MUST NOT be ACKed
    const aOnC = devCF7.devices.get(devA.state!.deviceId)!;
    devCF7.devices.set(aOnC.deviceId, { ...aOnC, revokedAt: clockMs });
    queueC = [rot2Pkt];
    ackedC.length = 0;
    await devCF7.engine.syncNow();
    expect(ackedC).not.toContain('op-f7-rot-2');

    // --- F8: revokeDevice partial-failure consistency & idempotent retry (no duplicate rotation packet!) ---
    let failPushOnce = true;
    let failEpochOnce = true;
    const seenRotOpIds: string[] = [];
    const f8Fetch: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      if (p === '/v1/sync/push' && init?.body) {
        const body = JSON.parse(String(init.body)) as { packets: Array<{ packetId: string }> };
        for (const pkt of body.packets) {
          if (pkt.packetId.startsWith('op-rot-')) seenRotOpIds.push(pkt.packetId);
        }
        if (failPushOnce) {
          failPushOnce = false;
          return new Response(JSON.stringify({ error: 'temp_fail', message: 'Push failed' }), { status: 503 });
        }
      }
      if (p === '/v1/sync/epoch' && failEpochOnce) {
        failEpochOnce = false;
        return new Response(JSON.stringify({ error: 'temp_fail', message: 'Epoch failed' }), { status: 503 });
      }
      return relayFetch(input, init);
    };
    const devAF8 = createFakeDevice({ name: 'Laptop A F8', fetchImpl: f8Fetch, now: () => clockMs });
    devAF8.state = { ...devA.state! };
    for (const [k, v] of devA.devices.entries()) devAF8.devices.set(k, { ...v });

    // Attempt 1: server revoke succeeds, push fails -> B stays revoked locally, pendingRotation saved (pushed: false)
    await expect(devAF8.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow();
    expect(devAF8.devices.get(devB.state!.deviceId)?.revokedAt).toBeDefined();
    expect(devAF8.state?.pendingRotation?.pushed).toBe(false);
    expect(devAF8.state?.keyEpoch).toBe(1);
    const firstRotOpId = devAF8.state!.pendingRotation!.opId!;

    // Attempt 2: retry pushes exact same opId, then advanceEpoch fails -> pushed: true, still epoch 1
    await expect(devAF8.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow();
    expect(devAF8.state?.pendingRotation?.pushed).toBe(true);
    expect(devAF8.devices.get(devB.state!.deviceId)?.revokedAt).toBeDefined();
    expect(seenRotOpIds).toEqual([firstRotOpId, firstRotOpId]);

    // Attempt 3: syncNow() completes advanceEpoch without pushing a duplicate rotation packet!
    await devAF8.engine.syncNow();
    expect(seenRotOpIds).toEqual([firstRotOpId, firstRotOpId]);
    expect(devAF8.state?.pendingRotation).toBeUndefined();
    expect(devAF8.state?.keyEpoch).toBe(2);

    // --- M2 + M6: prune previousSyncKeys (cap <= 5 & > 30d TTL) and syncAppliedOps (> 60d TTL) ---
    const oldKeys: Record<number, CryptoKey> = {};
    const oldTimes: Record<number, number> = {};
    for (let ep = 1; ep <= 7; ep++) {
      oldKeys[ep] = await generateSyncGroupKey();
      oldTimes[ep] = ep === 1 ? clockMs - PACKET_RETENTION_TTL_MS - 10_000 : clockMs - 1000 * (10 - ep);
    }
    devAF8.state = {
      ...devAF8.state!,
      keyEpoch: 8,
      previousSyncKeys: oldKeys,
      previousSyncKeyReplacedAt: oldTimes,
    };
    devAF8.appliedOps.set('op-old-61d', {
      opId: 'op-old-61d',
      senderDeviceId: devC.state!.deviceId,
      deviceSeq: 1,
      hlc: '1000000000000-00000-dev-c',
      appliedAt: clockMs - PACKET_RETENTION_TTL_MS * 2 - 5000,
    });
    devAF8.appliedOps.set('op-recent-10d', {
      opId: 'op-recent-10d',
      senderDeviceId: devC.state!.deviceId,
      deviceSeq: 2,
      hlc: '1000000000001-00000-dev-c',
      appliedAt: clockMs - 10 * 24 * 60 * 60 * 1000,
    });
    const m2Fetch: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      if (p === '/v1/sync/pull') {
        return new Response(
          JSON.stringify({ packets: [], hasMore: false, retentionGap: false, currentKeyEpoch: 8 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return relayFetch(input, init);
    };
    const devAM2 = createFakeDevice({ name: 'Laptop A M2', fetchImpl: m2Fetch, now: () => clockMs });
    devAM2.state = { ...devAF8.state! };
    for (const [k, v] of devAF8.appliedOps.entries()) devAM2.appliedOps.set(k, v);
    await devAM2.engine.syncNow();
    expect(Object.keys(devAM2.state!.previousSyncKeys!).map(Number).sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
    expect(devAM2.appliedOps.has('op-old-61d')).toBe(false);
    expect(devAM2.appliedOps.has('op-recent-10d')).toBe(true);

    // --- L17: pendingBook honors isConflictResolution: true for book_notes and highlight without creating a conflict ---
    const pendingSha = '3333333333333333333333333333333333333333333333333333333333333333';
    devAM2.pendingBooks.set(pendingSha, {
      sha256: pendingSha,
      format: 'epub',
      title: 'Pending Resolution Book',
      author: 'Author',
      fileSize: 1000,
      status: 'currently_reading',
      isFavorite: false,
      personalNotes: 'Local divergent draft',
      addedAt: clockMs,
      progress: { percentage: 10 },
      readingSeconds: 0,
      bookmarks: [],
      highlights: [
        {
          id: 'hl-pb-res-1',
          bookId: pendingSha,
          quote: 'Sample line',
          note: 'Old highlight note',
          color: 'amber',
          createdAt: clockMs,
          updatedAt: clockMs,
          locationLabel: 'Ch 1',
          percentage: 10,
        },
      ],
      sessions: [],
      notesHlc: `${String(clockMs).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
      updatedHlc: `${String(clockMs).padStart(13, '0')}-00001-${devA.state!.deviceId}`,
      awaitingLocalFile: true,
    });
    const resNotePkt = await encryptSyncPayload({
      payload: {
        opId: 'op-l17-note-res',
        senderDeviceId: devC.state!.deviceId,
        deviceSeq: 600,
        hlc: `${String(clockMs + 5000).padStart(13, '0')}-00001-${devC.state!.deviceId}`,
        entityType: 'book_notes',
        entityId: pendingSha,
        bookSha256: pendingSha,
        action: 'upsert',
        data: { personalNotes: 'Resolved merged note', isConflictResolution: true },
      },
      syncKey: devAM2.state!.syncKey!,
      groupId,
      keyEpoch: 8,
    });
    const resHlPkt = await encryptSyncPayload({
      payload: {
        opId: 'op-l17-hl-res',
        senderDeviceId: devC.state!.deviceId,
        deviceSeq: 601,
        hlc: `${String(clockMs + 5001).padStart(13, '0')}-00001-${devC.state!.deviceId}`,
        entityType: 'highlight',
        entityId: 'hl-pb-res-1',
        bookSha256: pendingSha,
        action: 'upsert',
        data: {
          id: 'hl-pb-res-1',
          quote: 'Sample line',
          note: 'Resolved highlight note',
          color: 'amber',
          createdAt: clockMs,
          updatedAt: clockMs + 5001,
          locationLabel: 'Ch 1',
          percentage: 10,
          isConflictResolution: true,
        },
      },
      syncKey: devAM2.state!.syncKey!,
      groupId,
      keyEpoch: 8,
    });
    let servedL17 = false;
    const l17Fetch: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      if (p === '/v1/sync/pull') {
        const pkts = servedL17 ? [] : [resNotePkt, resHlPkt];
        servedL17 = true;
        return new Response(
          JSON.stringify({ packets: pkts, hasMore: false, retentionGap: false, currentKeyEpoch: 8 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (p === '/v1/sync/ack') {
        return new Response(JSON.stringify({ ackedCount: 2, deletedPacketsCount: 2 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return relayFetch(input, init);
    };
    const devAL17 = createFakeDevice({ name: 'Laptop A L17', fetchImpl: l17Fetch, now: () => clockMs });
    devAL17.state = { ...devAM2.state! };
    devAL17.pendingBooks.set(pendingSha, devAM2.pendingBooks.get(pendingSha)!);
    await devAL17.engine.syncNow();
    expect(devAL17.pendingBooks.get(pendingSha)?.personalNotes).toBe('Resolved merged note');
    expect(devAL17.pendingBooks.get(pendingSha)?.highlights[0]?.note).toBe('Resolved highlight note');
    expect(devAL17.conflicts.size).toBe(0);
  });

  it('G-1: handles concurrent dual-revocation race safely without installing losing unaccepted epoch keys', async () => {
    const rawKeyHex = async (key: CryptoKey) =>
      Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

    // --- Helper to pair A, B (target), C at epoch 1 ---
    const setupThree = async (
      nameSuffix: string,
      fetchA: typeof fetch,
      fetchC: typeof fetch = relayFetch
    ) => {
      const devA = createFakeDevice({ name: `A-${nameSuffix}`, fetchImpl: fetchA, now: () => clockMs });
      const devB = createFakeDevice({ name: `B-${nameSuffix}`, fetchImpl: relayFetch, now: () => clockMs });
      const devC = createFakeDevice({ name: `C-${nameSuffix}`, fetchImpl: fetchC, now: () => clockMs });
      await pairNodes(devA, devB, advance);
      await pairNodes(devA, devC, advance);
      await devB.engine.syncNow();
      await devC.engine.syncNow();
      return { devA, devB, devC };
    };

    // --- Cases 1 & 3: C wins concurrent revoke; A's push is rejected with stale_key_epoch ---
    // A must discard its losing pending rotation, NEVER install its own key, preserve revocation state,
    // authenticate C's winning rotation via pinned signing key, and adopt C's epoch-2 key!
    {
      let aPushBlocked = true;
      let aAdvanceCalls = 0;
      const aSentEpoch2Pushes: string[] = [];
      let releaseAPush!: () => void;
      const aPushGate = new Promise<void>((resolve) => {
        releaseAPush = resolve;
      });
      let aSawPushAttempt!: () => void;
      const aEnteredPush = new Promise<void>((resolve) => {
        aSawPushAttempt = resolve;
      });

      const gatedAFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/push' && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { packets: Array<{ packetId: string; keyEpoch: number }> };
          for (const pkt of parsed.packets) {
            if (pkt.keyEpoch >= 2) aSentEpoch2Pushes.push(pkt.packetId);
          }
          if (aPushBlocked && parsed.packets.some((pkt) => pkt.packetId.startsWith('op-rot-'))) {
            aPushBlocked = false;
            aSawPushAttempt();
            await aPushGate;
          }
        }
        if (p === '/v1/sync/epoch') aAdvanceCalls += 1;
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('c-wins', gatedAFetch);
      const aOldKeyHex = await rawKeyHex(devA.state!.syncKey!);

      // Start A's revocation first (paused right before A's rotation push hits relay)
      const aRevokePromise = devA.engine.revokeDevice(devB.state!.deviceId);
      await aEnteredPush;
      const aLosingKeyHex = await rawKeyHex(devA.state!.pendingRotation!.newSyncKey);

      // C revokes B FIRST and advances relay to epoch 2 with C's winning key!
      const cRot = await devC.engine.revokeDevice(devB.state!.deviceId);
      expect(cRot.newKeyEpoch).toBe(2);
      const cWinningKeyHex = await rawKeyHex(devC.state!.syncKey!);
      expect(cWinningKeyHex).not.toBe(aLosingKeyHex);
      expect(cWinningKeyHex).not.toBe(aOldKeyHex);

      // Release A's paused rotation push -> relay rejects with stale_key_epoch (currentKeyEpoch: 2)
      releaseAPush();
      const aOutcome = await aRevokePromise;
      expect(aAdvanceCalls).toBe(0); // A MUST NOT call advanceEpoch after losing push!
      expect(aOutcome.newKeyEpoch).toBe(2);
      expect(devA.state?.pendingRotation).toBeUndefined();
      expect(devA.devices.get(devB.state!.deviceId)?.revokedAt).toBeDefined();
      const aFinalKeyHex = await rawKeyHex(devA.state!.syncKey!);
      expect(aFinalKeyHex).toBe(cWinningKeyHex);
      expect(aFinalKeyHex).not.toBe(aLosingKeyHex);
      expect(aSentEpoch2Pushes).toHaveLength(0);
    }

    // --- Case 2: A wins concurrent revoke; C loses and adopts A's epoch-2 key ---
    {
      let cPushBlocked = true;
      let releaseCPush!: () => void;
      const cPushGate = new Promise<void>((resolve) => {
        releaseCPush = resolve;
      });
      let cEnteredPushResolve!: () => void;
      const cEnteredPush = new Promise<void>((resolve) => {
        cEnteredPushResolve = resolve;
      });
      let cAdvanceCalls = 0;

      const gatedCFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/push' && init?.body && cPushBlocked) {
          const parsed = JSON.parse(String(init.body)) as { packets: Array<{ packetId: string }> };
          if (parsed.packets.some((pkt) => pkt.packetId.startsWith('op-rot-'))) {
            cPushBlocked = false;
            cEnteredPushResolve();
            await cPushGate;
          }
        }
        if (p === '/v1/sync/epoch') cAdvanceCalls += 1;
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('a-wins', relayFetch, gatedCFetch);
      const cRevokePromise = devC.engine.revokeDevice(devB.state!.deviceId);
      await cEnteredPush;
      const cLosingKeyHex = await rawKeyHex(devC.state!.pendingRotation!.newSyncKey);

      const aRot = await devA.engine.revokeDevice(devB.state!.deviceId);
      expect(aRot.newKeyEpoch).toBe(2);
      const aWinningKeyHex = await rawKeyHex(devA.state!.syncKey!);

      releaseCPush();
      const cOutcome = await cRevokePromise;
      expect(cAdvanceCalls).toBe(0);
      expect(cOutcome.newKeyEpoch).toBe(2);
      expect(devC.state?.pendingRotation).toBeUndefined();
      expect(devC.devices.get(devB.state!.deviceId)?.revokedAt).toBeDefined();
      expect(await rawKeyHex(devC.state!.syncKey!)).toBe(aWinningKeyHex);
      expect(await rawKeyHex(devC.state!.syncKey!)).not.toBe(cLosingKeyHex);
    }

    // --- Cases 4 & 9: Push times out AFTER server acceptance & retry after transient network error ---
    {
      let dropPushResponseAfterServerAccept = true;
      let failAdvanceTransient = true;
      const seenRotOpIds: string[] = [];
      const timeoutAFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/push' && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { packets: Array<{ packetId: string }> };
          for (const pkt of parsed.packets) {
            if (pkt.packetId.startsWith('op-rot-')) seenRotOpIds.push(pkt.packetId);
          }
          const realRes = await relayFetch(input, init);
          if (dropPushResponseAfterServerAccept && parsed.packets.some((pkt) => pkt.packetId.startsWith('op-rot-'))) {
            dropPushResponseAfterServerAccept = false;
            throw new TypeError('Simulated network timeout after server accepted rotation');
          }
          return realRes;
        }
        if (p === '/v1/sync/epoch' && failAdvanceTransient) {
          failAdvanceTransient = false;
          return new Response(JSON.stringify({ error: 'temp_unavailable', message: 'Retry epoch' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('timeout-accept', timeoutAFetch);
      await expect(devA.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow(/timeout/i);
      // Valid pending rotation MUST NOT be deleted before determining whether it was accepted
      expect(devA.state?.pendingRotation?.pushed).toBe(false);
      expect(devA.state?.keyEpoch).toBe(1);
      const opId = devA.state!.pendingRotation!.opId!;
      const intendedKeyHex = await rawKeyHex(devA.state!.pendingRotation!.newSyncKey);

      // Retry 1: idempotent server push returns acceptedOpIds: [opId]; advanceEpoch hits transient 503
      await expect(devA.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow();
      expect(devA.state?.pendingRotation?.pushed).toBe(true);
      expect(devA.state?.keyEpoch).toBe(1);
      expect(seenRotOpIds).toEqual([opId, opId]);

      // Retry 2: completes advanceEpoch(2) using exact same accepted rotation!
      const finalRot = await devA.engine.revokeDevice(devB.state!.deviceId);
      expect(finalRot.newKeyEpoch).toBe(2);
      expect(devA.state?.pendingRotation).toBeUndefined();
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(intendedKeyHex);

      // C pulls & adopts A's winning rotation
      await devC.engine.syncNow();
      expect(await rawKeyHex(devC.state!.syncKey!)).toBe(intendedKeyHex);
    }

    // --- Case 5: advanceEpoch returns 409 (C beat A to advanceEpoch after both pushes accepted at epoch 1) ---
    {
      let aPauseBeforeAdvance = true;
      let releaseAAdvance!: () => void;
      const aAdvanceGate = new Promise<void>((resolve) => {
        releaseAAdvance = resolve;
      });
      let aEnteredAdvanceResolve!: () => void;
      const aEnteredAdvance = new Promise<void>((resolve) => {
        aEnteredAdvanceResolve = resolve;
      });
      const aPostAdvancePushes: number[] = [];

      const advRaceAFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/epoch' && aPauseBeforeAdvance) {
          aPauseBeforeAdvance = false;
          aEnteredAdvanceResolve();
          await aAdvanceGate;
        }
        if (p === '/v1/sync/push' && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { packets: Array<{ keyEpoch: number }> };
          for (const pkt of parsed.packets) {
            if (pkt.keyEpoch >= 2) aPostAdvancePushes.push(pkt.keyEpoch);
          }
        }
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('adv-409', advRaceAFetch);
      const aPromise = devA.engine.revokeDevice(devB.state!.deviceId);
      await aEnteredAdvance;
      const aLosingKeyHex = await rawKeyHex(devA.state!.pendingRotation!.newSyncKey);

      // C completes push + advanceEpoch(2) first while A is paused right before advanceEpoch(2)
      await devC.engine.revokeDevice(devB.state!.deviceId);
      const cWinningKeyHex = await rawKeyHex(devC.state!.syncKey!);

      // Release A -> advanceEpoch(2) returns 409 invalid_key_epoch!
      // A must NOT commit aLosingKeyHex based solely on server epoch === 2; it discards pendingRotation and pulls C's winner!
      releaseAAdvance();
      const aRes = await aPromise;
      expect(aRes.newKeyEpoch).toBe(2);
      expect(devA.state?.pendingRotation).toBeUndefined();
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(cWinningKeyHex);
      expect(await rawKeyHex(devA.state!.syncKey!)).not.toBe(aLosingKeyHex);
      expect(aPostAdvancePushes).toHaveLength(0);
    }

    // --- Cases 6, 7 & 8: Winning rotation delayed, malformed/invalid signature, and from revoked sender ---
    {
      let aPushBlocked = true;
      let releaseAPush!: () => void;
      const aPushGate = new Promise<void>((resolve) => {
        releaseAPush = resolve;
      });
      let aEnteredPushResolve!: () => void;
      const aEnteredPush = new Promise<void>((resolve) => {
        aEnteredPushResolve = resolve;
      });
      let pullOverride: (() => Response) | null = null;
      const aPushedEpochs: number[] = [];

      const case678Fetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/pull' && pullOverride) {
          return pullOverride();
        }
        if (p === '/v1/sync/push' && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { packets: Array<{ packetId: string; keyEpoch: number }> };
          for (const pkt of parsed.packets) {
            aPushedEpochs.push(pkt.keyEpoch);
          }
          if (aPushBlocked && parsed.packets.some((pkt) => pkt.packetId.startsWith('op-rot-'))) {
            aPushBlocked = false;
            aEnteredPushResolve();
            await aPushGate;
          }
        }
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('delayed-bad', case678Fetch);
      const oldEpoch1Key = devA.state!.syncKey!;
      const oldEpoch1KeyHex = await rawKeyHex(oldEpoch1Key);
      const groupId = devA.state!.groupId!;

      // Enqueue an ordinary pending edit on A that MUST NOT be pushed using losing or old key
      const bookA = makeBook('book-g1-a', BOOK_SHA);
      devA.books.set(bookA.id, bookA);
      await devA.driver.enqueueLocalOps([createBookProgressSyncOp(bookA, { percentage: 15 })!], clockMs);

      const aRevokePromise = devA.engine.revokeDevice(devB.state!.deviceId);
      await aEnteredPush;
      const aLosingKeyHex = await rawKeyHex(devA.state!.pendingRotation!.newSyncKey);

      // C wins epoch 2, but simulate delayed delivery on A's pull first (Case 6)
      await devC.engine.revokeDevice(devB.state!.deviceId);
      const cWinningKeyHex = await rawKeyHex(devC.state!.syncKey!);
      pullOverride = () =>
        new Response(
          JSON.stringify({ packets: [], hasMore: false, retentionGap: false, currentKeyEpoch: 2 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      aPushedEpochs.length = 0;
      releaseAPush();
      const delayedOutcome = await aRevokePromise;
      expect(delayedOutcome.newKeyEpoch).toBe(1); // never rolled back & never installed losing key!
      expect(devA.state?.pendingRotation).toBeUndefined();
      expect(devA.state?.repairRequired).toBe(true);
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(oldEpoch1KeyHex);
      expect(await rawKeyHex(devA.state!.syncKey!)).not.toBe(aLosingKeyHex);
      expect(devA.devices.get(devB.state!.deviceId)?.revokedAt).toBeDefined();

      // Case 7: Malformed/invalid-signature winning rotation packet MUST be rejected, leaving A at epoch 1
      const badRotKey = await generateSyncGroupKey();
      const badBundle = await wrapSyncKeyForEpochRotation({
        newSyncKey: badRotKey,
        peerIdentityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
        fromDeviceId: devC.state!.deviceId,
        toDeviceId: devA.state!.deviceId,
        newKeyEpoch: 2,
      });
      const badSigPkt = await encryptSyncPayload({
        payload: {
          opId: 'op-g1-bad-sig',
          senderDeviceId: devC.state!.deviceId,
          deviceSeq: 800,
          hlc: `${String(clockMs + 100).padStart(13, '0')}-00001-${devC.state!.deviceId}`,
          entityType: 'key_rotation',
          entityId: 'epoch-2',
          action: 'upsert',
          data: {
            groupId,
            oldKeyEpoch: 1,
            newKeyEpoch: 2,
            bundles: { [devA.state!.deviceId]: badBundle },
            signature: bytesToBase64(new Uint8Array(64)),
          },
        },
        syncKey: oldEpoch1Key,
        groupId,
        keyEpoch: 1,
      });
      pullOverride = () =>
        new Response(
          JSON.stringify({ packets: [badSigPkt], hasMore: false, retentionGap: false, currentKeyEpoch: 2 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      aPushedEpochs.length = 0;
      const badRes = await devA.engine.syncNow();
      expect(badRes.repairRequired).toBe(true);
      expect(devA.state?.keyEpoch).toBe(1);
      expect(aPushedEpochs).toHaveLength(0); // zero pushes with losing or old key!

      // Case 8: Validly signed rotation from a locally REVOKED sender (B) MUST be rejected
      const revRotKey = await generateSyncGroupKey();
      const revBundle = await wrapSyncKeyForEpochRotation({
        newSyncKey: revRotKey,
        peerIdentityEcdhPubJwk: devA.state!.identityEcdhPublicJwk!,
        fromDeviceId: devB.state!.deviceId,
        toDeviceId: devA.state!.deviceId,
        newKeyEpoch: 2,
      });
      const revFields = {
        groupId,
        senderDeviceId: devB.state!.deviceId,
        opId: 'op-g1-revoked-sender',
        deviceSeq: 801,
        hlc: `${String(clockMs + 101).padStart(13, '0')}-00001-${devB.state!.deviceId}`,
        oldKeyEpoch: 1,
        newKeyEpoch: 2,
        bundles: { [devA.state!.deviceId]: revBundle },
      };
      const revSig = await signKeyRotationPayload({
        privateKey: devB.state!.identitySignPrivateKey!,
        fields: revFields,
      });
      const revPkt = await encryptSyncPayload({
        payload: {
          opId: revFields.opId,
          senderDeviceId: revFields.senderDeviceId,
          deviceSeq: revFields.deviceSeq,
          hlc: revFields.hlc,
          entityType: 'key_rotation',
          entityId: 'epoch-2',
          action: 'upsert',
          data: {
            groupId,
            oldKeyEpoch: 1,
            newKeyEpoch: 2,
            bundles: revFields.bundles,
            signature: revSig,
          },
        },
        syncKey: oldEpoch1Key,
        groupId,
        keyEpoch: 1,
      });
      pullOverride = () =>
        new Response(
          JSON.stringify({ packets: [revPkt], hasMore: false, retentionGap: false, currentKeyEpoch: 2 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      aPushedEpochs.length = 0;
      const revRes = await devA.engine.syncNow();
      expect(revRes.repairRequired).toBe(true);
      expect(devA.state?.keyEpoch).toBe(1);
      expect(aPushedEpochs).toHaveLength(0);

      // Finally lift delay -> real winning rotation from C arrives, authenticates, and A recovers to epoch 2 with C's key!
      pullOverride = null;
      const recovered = await devA.engine.syncNow();
      expect(recovered.rotatedToEpoch).toBe(2);
      expect(recovered.repairRequired).toBeFalsy();
      expect(devA.state?.keyEpoch).toBe(2);
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(cWinningKeyHex);
      expect(await rawKeyHex(devA.state!.syncKey!)).not.toBe(aLosingKeyHex);
      // Pending ordinary progress was ONLY ever pushed at epoch 2 after recovery!
      expect(aPushedEpochs).toEqual([2]);
    }
  });

  it('L-new: recovers safely when POST /v1/sync/epoch commits on server but response is lost, while rejecting rival/conflicting rotations', async () => {
    const rawKeyHex = async (key: CryptoKey) =>
      Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

    const setupThree = async (nameSuffix: string, fetchA: typeof fetch) => {
      const devA = createFakeDevice({ name: `A-${nameSuffix}`, fetchImpl: fetchA, now: () => clockMs });
      const devB = createFakeDevice({ name: `B-${nameSuffix}`, fetchImpl: relayFetch, now: () => clockMs });
      const devC = createFakeDevice({ name: `C-${nameSuffix}`, fetchImpl: relayFetch, now: () => clockMs });
      await pairNodes(devA, devB, advance);
      await pairNodes(devA, devC, advance);
      await devB.engine.syncNow();
      await devC.engine.syncNow();
      return { devA, devB, devC };
    };

    // --- 1. Server accepts rotation + transient 503 + lost response + peer ACKs/deletes rotation packet -> retry succeeds! ---
    {
      let epochCalls = 0;
      const seenRotOpIds: string[] = [];
      const seenEpochTokens: string[] = [];
      const epochResponses: Array<{ idempotentReplay?: boolean; rotationToken?: string }> = [];

      const lnewFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/push' && init?.body) {
          const body = JSON.parse(String(init.body)) as { packets: Array<{ packetId: string }> };
          for (const pkt of body.packets) {
            if (pkt.packetId.startsWith('op-rot-')) seenRotOpIds.push(pkt.packetId);
          }
        }
        if (p === '/v1/sync/epoch') {
          epochCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { rotationToken?: string };
          if (body.rotationToken) seenEpochTokens.push(body.rotationToken);
          // Call 1: transient 503 before reaching server
          if (epochCalls === 1) {
            return new Response(
              JSON.stringify({ error: 'temp_unavailable', message: 'Temporary 503' }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          }
          // Call 2: forward to server (COMMITS epoch 2!), then drop the HTTP response
          const realRes = await relayFetch(input, init);
          if (epochCalls === 2) {
            expect(realRes.status).toBe(200);
            throw new TypeError('Simulated lost response after epoch commit');
          }
          const cloned = (await realRes.clone().json()) as {
            idempotentReplay?: boolean;
            rotationToken?: string;
          };
          epochResponses.push(cloned);
          return realRes;
        }
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('lost-resp', lnewFetch);
      const bookA = makeBook('book-lnew-1', BOOK_SHA);
      devA.books.set(bookA.id, bookA);

      // Attempt 1: hits transient 503 on advanceEpoch; pendingRotation stays persisted (pushed: true)
      await expect(devA.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow();
      expect(devA.state?.pendingRotation?.pushed).toBe(true);
      expect(devA.state?.pendingRotation?.rotationToken).toMatch(/^[0-9a-f]{64}$/);
      const rotOpId = devA.state!.pendingRotation!.opId!;
      const rotToken = devA.state!.pendingRotation!.rotationToken!;
      const intendedKeyHex = await rawKeyHex(devA.state!.pendingRotation!.newSyncKey);

      // Attempt 2: server commits epoch 2, response is lost!
      await expect(devA.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow(/lost response/i);
      expect(devA.state?.pendingRotation?.pushed).toBe(true);
      expect(devA.state?.keyEpoch).toBe(1);

      // Peer C pulls op-rot-A, adopts epoch 2, AND ACKs it -> server physically DELETES packets row!
      await devC.engine.syncNow();
      expect(devC.state?.keyEpoch).toBe(2);
      expect(await rawKeyHex(devC.state!.syncKey!)).toBe(intendedKeyHex);
      expect(
        harness.raw
          .prepare('SELECT COUNT(*) AS c FROM packets WHERE group_id = ? AND packet_id = ?')
          .get(devA.state!.groupId!, rotOpId)
      ).toEqual({ c: 0 });

      // Attempt 3: A retries via syncNow() -> receives idempotentReplay: true with exact matching token!
      // A MUST NOT enter re_pair_required, MUST commit intendedKeyHex, and MUST NOT re-push op-rot-A!
      await devA.driver.enqueueLocalOps([createBookProgressSyncOp(bookA, { percentage: 42 })!], clockMs);
      const syncRes = await devA.engine.syncNow();
      expect(syncRes.repairRequired).toBeFalsy();
      expect(devA.state?.repairRequired).toBeFalsy();
      expect(devA.state?.pendingRotation).toBeUndefined();
      expect(devA.state?.keyEpoch).toBe(2);
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(intendedKeyHex);
      expect(seenRotOpIds).toEqual([rotOpId]);
      expect(seenEpochTokens).toEqual([rotToken, rotToken, rotToken]);
      expect(epochResponses).toHaveLength(1);
      expect(epochResponses[0]?.idempotentReplay).toBe(true);
      expect(epochResponses[0]?.rotationToken).toBe(rotToken);

      // C receives A's epoch-2 progress cleanly
      await devC.engine.syncNow();
      expect(devC.books.get(bookA.id)?.progress.percentage ?? devC.pendingBooks.get(BOOK_SHA)?.progress.percentage).toBe(42);
    }

    // --- 2. Packetless rotation (all remaining peers unconfirmed/deferred) with lost response -> retry succeeds! ---
    {
      let dropOnce = true;
      const seenTokens: string[] = [];
      let replayFlag: boolean | undefined;

      const packetlessFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/epoch') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { rotationToken?: string };
          if (body.rotationToken) seenTokens.push(body.rotationToken);
          const realRes = await relayFetch(input, init);
          if (dropOnce) {
            dropOnce = false;
            expect(realRes.status).toBe(200);
            throw new TypeError('Dropped packetless epoch response');
          }
          replayFlag = ((await realRes.clone().json()) as { idempotentReplay?: boolean }).idempotentReplay;
          return realRes;
        }
        return relayFetch(input, init);
      };

      const devSolo = createFakeDevice({ name: 'Solo-A', fetchImpl: packetlessFetch, now: () => clockMs });
      const devTarget = createFakeDevice({ name: 'Solo-B', fetchImpl: relayFetch, now: () => clockMs });
      await pairNodes(devSolo, devTarget, advance);
      const devDeferred = createFakeDevice({ name: 'Solo-Deferred', fetchImpl: relayFetch, now: () => clockMs });
      await pairNodes(devSolo, devDeferred, advance);
      const defRec = devSolo.devices.get(devDeferred.state!.deviceId)!;
      devSolo.devices.set(defRec.deviceId, { ...defRec, identityEcdhVerified: false });

      await expect(devSolo.engine.revokeDevice(devTarget.state!.deviceId)).rejects.toThrow(/Dropped packetless/i);
      const savedToken = devSolo.state!.pendingRotation!.rotationToken!;
      const savedKeyHex = await rawKeyHex(devSolo.state!.pendingRotation!.newSyncKey);
      expect(devSolo.state?.pendingRotation?.opId).toBeUndefined();
      expect(savedToken).toMatch(/^[0-9a-f]{64}$/);

      // Retry via revokeDevice(target) -> exact same token -> idempotentReplay: true!
      const done = await devSolo.engine.revokeDevice(devTarget.state!.deviceId);
      expect(done.newKeyEpoch).toBe(2);
      expect(done.deferredKeyPeerIds).toEqual([defRec.deviceId]);
      expect(replayFlag).toBe(true);
      expect(seenTokens).toEqual([savedToken, savedToken]);
      expect(devSolo.state?.repairRequired).toBeFalsy();
      expect(devSolo.state?.pendingRotation).toBeUndefined();
      expect(await rawKeyHex(devSolo.state!.syncKey!)).toBe(savedKeyHex);
    }

    // --- 3. Concurrent rival advances epoch with its own token -> A's retry gets 409, discards losing key, adopts C's winner ---
    {
      let aPauseBeforeAdvance = true;
      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let enteredA!: () => void;
      const aAtEpoch = new Promise<void>((resolve) => {
        enteredA = resolve;
      });

      const rivalFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/epoch' && aPauseBeforeAdvance) {
          aPauseBeforeAdvance = false;
          enteredA();
          await gateA;
        }
        return relayFetch(input, init);
      };

      const { devA, devB, devC } = await setupThree('rival-token', rivalFetch);
      const aRevokePromise = devA.engine.revokeDevice(devB.state!.deviceId);
      await aAtEpoch;
      const aLosingKeyHex = await rawKeyHex(devA.state!.pendingRotation!.newSyncKey);

      await devC.engine.revokeDevice(devB.state!.deviceId);
      const cWinningKeyHex = await rawKeyHex(devC.state!.syncKey!);

      releaseA();
      const aRes = await aRevokePromise;
      expect(aRes.newKeyEpoch).toBe(2);
      expect(devA.state?.pendingRotation).toBeUndefined();
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(cWinningKeyHex);
      expect(await rawKeyHex(devA.state!.syncKey!)).not.toBe(aLosingKeyHex);
    }

    // --- 4. Client rejects forged/mismatched rotationToken in a 200 idempotentReplay response ---
    {
      const badConfirmFetch: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p === '/v1/sync/epoch') {
          const realRes = await relayFetch(input, init);
          const json = (await realRes.json()) as { groupId: string; currentKeyEpoch: number };
          return new Response(
            JSON.stringify({
              groupId: json.groupId,
              currentKeyEpoch: json.currentKeyEpoch,
              idempotentReplay: true,
              rotationToken: 'f'.repeat(64),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return relayFetch(input, init);
      };

      const { devA, devB } = await setupThree('bad-confirm', badConfirmFetch);
      const oldKeyHex = await rawKeyHex(devA.state!.syncKey!);
      await expect(devA.engine.revokeDevice(devB.state!.deviceId)).rejects.toThrow(
        /mismatched epoch advancement confirmation/i
      );
      expect(devA.state?.keyEpoch).toBe(1);
      expect(await rawKeyHex(devA.state!.syncKey!)).toBe(oldKeyHex);
      expect(devA.state?.pendingRotation).toBeDefined();
    }
  });

  it('Presence: refreshes monotonic lastSeenAt via GET /v1/devices and authenticated packets without trusting unknown, altered, or un-revoked rows', async () => {
    let listDevicesOverride: ((res: Response) => Promise<Response> | Response) | null = null;
    const fetchB: typeof fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      const res = await relayFetch(input, init);
      if (p === '/v1/devices' && listDevicesOverride) {
        return listDevicesOverride(res);
      }
      return res;
    };

    const devA = createFakeDevice({ name: 'Presence-A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Presence-B', fetchImpl: fetchB, now: () => clockMs });
    const devC = createFakeDevice({ name: 'Presence-C', fetchImpl: relayFetch, now: () => clockMs });
    await pairNodes(devA, devB, advance);
    await pairNodes(devA, devC, advance);
    await devB.engine.syncNow();
    await devC.engine.syncNow();

    // 1. Current device lastSeenAt is initialized on pairing and updated after syncNow()
    const selfInitial = devB.devices.get(devB.state!.deviceId)!.lastSeenAt!;
    expect(selfInitial).toBeGreaterThan(0);
    advance(60_000);
    await devB.engine.syncNow();
    expect(devB.devices.get(devB.state!.deviceId)!.lastSeenAt!).toBeGreaterThanOrEqual(
      selfInitial + 60_000
    );

    // 2. Non-device_meta authenticated packet (book_progress) advances peer lastSeenAt on receiver
    const aOnBBeforePacket = devB.devices.get(devA.state!.deviceId)!.lastSeenAt ?? 0;
    advance(120_000);
    const book = makeBook('book-presence-1', BOOK_SHA);
    devA.books.set(book.id, book);
    await devA.driver.enqueueLocalOps([createBookProgressSyncOp(book, { percentage: 25 })!], clockMs);
    await devA.engine.syncNow();
    const afterPacketSyncTime = clockMs;
    await devB.engine.syncNow();
    expect(devB.devices.get(devA.state!.deviceId)!.lastSeenAt!).toBeGreaterThanOrEqual(
      Math.max(aOnBBeforePacket + 1, afterPacketSyncTime)
    );

    // 3. Advance clock > 10 min (LAST_SEEN_THROTTLE_MS). A syncs (no packets for B).
    //    B calls syncNow() -> fetches GET /v1/devices and merges A's new server lastSeenAt!
    const aSeenBeforeServerBump = devB.devices.get(devA.state!.deviceId)!.lastSeenAt!;
    advance(11 * 60_000);
    await devA.engine.syncNow();
    const aExpectedServerSeen = clockMs;
    await devB.engine.syncNow();
    expect(devB.devices.get(devA.state!.deviceId)!.lastSeenAt!).toBe(aExpectedServerSeen);
    expect(devB.devices.get(devA.state!.deviceId)!.lastSeenAt!).toBeGreaterThan(
      aSeenBeforeServerBump
    );

    // 4. Security & monotonicity: locally revoke C, then have GET /v1/devices return:
    //    - an older lastSeenAt for A (MUST NOT move backward),
    //    - an altered pubSignJwk for A (MUST NOT overwrite pinned identitySignPubJwk),
    //    - an unknown forged device (MUST NOT be added to syncDevices),
    //    - C as active (revokedAt: null) with a newer timestamp (MUST NOT un-revoke or mutate C).
    const cRevokedAt = clockMs;
    devB.devices.set(devC.state!.deviceId, {
      ...devB.devices.get(devC.state!.deviceId)!,
      revokedAt: cRevokedAt,
      lastSeenAt: 1000,
    });
    const pinnedASign = JSON.stringify(devB.devices.get(devA.state!.deviceId)!.identitySignPubJwk);
    const pinnedAEcdh = JSON.stringify(devB.devices.get(devA.state!.deviceId)!.identityEcdhPubJwk);
    const pinnedAName = devB.devices.get(devA.state!.deviceId)!.name;
    const pinnedASeen = devB.devices.get(devA.state!.deviceId)!.lastSeenAt!;
    const decoyKeys = await generateDeviceIdentityKeys();

    listDevicesOverride = async (res) => {
      const json = (await res.json()) as {
        groupId: string;
        currentKeyEpoch: number;
        devices: Array<{
          deviceId: string;
          pubSignJwk: JsonWebKey;
          keyEpochHint: number;
          createdAt: number;
          lastSeenAt: number;
          revokedAt: number | null;
        }>;
      };
      const tampered = json.devices.map((d) => {
        if (d.deviceId === devA.state!.deviceId) {
          return {
            ...d,
            pubSignJwk: decoyKeys.signPublicJwk,
            lastSeenAt: 12345, // older than pinnedASeen!
          };
        }
        if (d.deviceId === devC.state!.deviceId) {
          return {
            ...d,
            revokedAt: null,
            lastSeenAt: clockMs + 999_999,
          };
        }
        return d;
      });
      tampered.push({
        deviceId: 'dev-forged-unknown-01',
        pubSignJwk: decoyKeys.signPublicJwk,
        keyEpochHint: json.currentKeyEpoch,
        createdAt: clockMs,
        lastSeenAt: clockMs + 999_999,
        revokedAt: null,
      });
      return new Response(
        JSON.stringify({ ...json, devices: tampered }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    advance(61_000);
    await devB.engine.refreshDevicePresence({ force: true });
    expect(devB.devices.has('dev-forged-unknown-01')).toBe(false);
    const aAfter = devB.devices.get(devA.state!.deviceId)!;
    expect(aAfter.lastSeenAt).toBe(pinnedASeen); // monotonic — never rolled back!
    expect(JSON.stringify(aAfter.identitySignPubJwk)).toBe(pinnedASign);
    expect(JSON.stringify(aAfter.identityEcdhPubJwk)).toBe(pinnedAEcdh);
    expect(aAfter.name).toBe(pinnedAName);
    const cAfter = devB.devices.get(devC.state!.deviceId)!;
    expect(cAfter.revokedAt).toBe(cRevokedAt); // never un-revoked!
    expect(cAfter.lastSeenAt).toBe(1000); // revoked peer metadata untouched!

    // 5. N2: Unreasonable future lastSeenAt values (> +5 min) are rejected without mutating local state,
    //    while timestamps within the +5 min skew allowance update monotonically.
    const aBeforeFuture = devB.devices.get(devA.state!.deviceId)!.lastSeenAt!;
    const setALastSeenOverride = (value: number) => {
      listDevicesOverride = async (res) => {
        const json = (await res.json()) as {
          groupId: string;
          currentKeyEpoch: number;
          devices: Array<{
            deviceId: string;
            pubSignJwk: JsonWebKey;
            keyEpochHint: number;
            createdAt: number;
            lastSeenAt: number;
            revokedAt: number | null;
          }>;
        };
        return new Response(
          JSON.stringify({
            ...json,
            devices: json.devices.map((d) =>
              d.deviceId === devA.state!.deviceId ? { ...d, lastSeenAt: value } : d
            ),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };
    };

    // +5 min + 1 ms -> rejected
    advance(61_000);
    setALastSeenOverride(clockMs + 5 * 60_000 + 1);
    await devB.engine.refreshDevicePresence({ force: true });
    expect(devB.devices.get(devA.state!.deviceId)!.lastSeenAt).toBe(aBeforeFuture);

    // +1 year -> rejected
    advance(61_000);
    setALastSeenOverride(clockMs + 365 * 24 * 60 * 60_000);
    await devB.engine.refreshDevicePresence({ force: true });
    expect(devB.devices.get(devA.state!.deviceId)!.lastSeenAt).toBe(aBeforeFuture);

    // Exact +5 min boundary -> accepted monotonically (pinned keys still untouched)
    advance(61_000);
    const allowedFuture = clockMs + 5 * 60_000;
    setALastSeenOverride(allowedFuture);
    await devB.engine.refreshDevicePresence({ force: true });
    const aAfterAllowed = devB.devices.get(devA.state!.deviceId)!;
    expect(aAfterAllowed.lastSeenAt).toBe(allowedFuture);
    expect(JSON.stringify(aAfterAllowed.identitySignPubJwk)).toBe(pinnedASign);
    expect(JSON.stringify(aAfterAllowed.identityEcdhPubJwk)).toBe(pinnedAEcdh);

    listDevicesOverride = null;
  });

  it('L16: resolves conflicts atomically with full rollback on failure and preserves isConflictResolution', async () => {
    const devA = createFakeDevice({ name: 'Conflict-A', fetchImpl: relayFetch, now: () => clockMs });
    const devB = createFakeDevice({ name: 'Conflict-B', fetchImpl: relayFetch, now: () => clockMs });
    await pairNodes(devA, devB, advance);

    const bookA = makeBook('book-l16-a', BOOK_SHA);
    bookA.personalNotes = 'Local A note';
    devA.books.set(bookA.id, bookA);
    const bookB = makeBook('book-l16-b', BOOK_SHA);
    bookB.personalNotes = 'Local A note';
    devB.books.set(bookB.id, bookB);

    const hlA: Highlight = {
      id: 'hl-l16-1',
      bookId: bookA.id,
      quote: 'Passage',
      note: 'Local highlight note',
      color: 'amber',
      locationLabel: 'Ch 1',
      percentage: 10,
      createdAt: clockMs,
      updatedAt: clockMs,
    };
    devA.highlights.set(hlA.id, { ...hlA });
    devB.highlights.set(hlA.id, { ...hlA, bookId: bookB.id });

    const noteConflict: SyncConflictRecord = {
      conflictId: 'conflict-l16-book',
      entityType: 'book_notes',
      entityKey: `book_notes:${BOOK_SHA}`,
      bookSha256: BOOK_SHA,
      localText: 'Local A note',
      remoteText: 'Remote B note',
      localHlc: `${clockMs}-0001-${devA.state!.deviceId}`,
      remoteHlc: `${clockMs}-0001-${devB.state!.deviceId}`,
      remoteDeviceId: devB.state!.deviceId,
      remoteDeviceName: 'Conflict-B',
      detectedAt: clockMs,
      resolved: false,
    };
    devA.conflicts.set(noteConflict.conflictId, noteConflict);

    // Non-existent conflict ID is a safe no-op
    await devA.engine.resolveConflict('does-not-exist', 'keep_local');
    expect(devA.outbox.size).toBe(0);

    // Inject failure at each write stage: domain, outbox, conflict. Every stage must roll back cleanly.
    const seqBefore = devA.state!.nextSeq;
    const hlcBefore = devA.state!.lastHlc;
    for (const stage of ['domain', 'outbox', 'conflict'] as const) {
      devA.failNextResolveStage = stage;
      await expect(
        devA.engine.resolveConflict(noteConflict.conflictId, 'merged', 'Should roll back')
      ).rejects.toThrow();
      expect(devA.books.get(bookA.id)!.personalNotes).toBe('Local A note');
      expect(devA.outbox.size).toBe(0);
      expect(devA.state!.nextSeq).toBe(seqBefore);
      expect(devA.state!.lastHlc).toBe(hlcBefore);
      expect(devA.conflicts.get(noteConflict.conflictId)!.resolved).toBe(false);
    }

    // Successful book_notes resolution updates book, enqueues outbox with isConflictResolution: true, and marks resolved
    advance(5_000);
    await devA.engine.resolveConflict(noteConflict.conflictId, 'merged', 'Resolved A+B note');
    expect(devA.books.get(bookA.id)!.personalNotes).toBe('Resolved A+B note');
    expect(devA.conflicts.get(noteConflict.conflictId)!.resolved).toBe(true);
    expect(devA.outbox.size).toBe(1);
    const bookOp = Array.from(devA.outbox.values())[0];
    expect(bookOp.entityType).toBe('book_notes');
    expect(bookOp.payload.data?.isConflictResolution).toBe(true);
    expect(bookOp.payload.data?.personalNotes).toBe('Resolved A+B note');
    expect(devA.state!.nextSeq).toBe(seqBefore + 1);

    // Propagates cleanly to devB without creating a recursive conflict
    await devA.engine.syncNow();
    await devB.engine.syncNow();
    expect(devB.books.get(bookB.id)!.personalNotes).toBe('Resolved A+B note');
    expect(devB.conflicts.size).toBe(0);

    // Successful highlight_note resolution + rollback check
    const hlConflict: SyncConflictRecord = {
      conflictId: 'conflict-l16-hl',
      entityType: 'highlight_note',
      entityKey: `highlight_note:${hlA.id}`,
      bookSha256: BOOK_SHA,
      localText: 'Local highlight note',
      remoteText: 'Remote highlight note',
      localHlc: `${clockMs}-0002-${devA.state!.deviceId}`,
      remoteHlc: `${clockMs}-0002-${devB.state!.deviceId}`,
      remoteDeviceId: devB.state!.deviceId,
      remoteDeviceName: 'Conflict-B',
      detectedAt: clockMs,
      resolved: false,
    };
    devA.conflicts.set(hlConflict.conflictId, hlConflict);
    devA.failNextResolveStage = 'conflict';
    await expect(
      devA.engine.resolveConflict(hlConflict.conflictId, 'use_remote')
    ).rejects.toThrow();
    expect(devA.highlights.get(hlA.id)!.note).toBe('Local highlight note');
    expect(devA.outbox.size).toBe(0);
    expect(devA.conflicts.get(hlConflict.conflictId)!.resolved).toBe(false);

    advance(5_000);
    await devA.engine.resolveConflict(hlConflict.conflictId, 'use_remote');
    expect(devA.highlights.get(hlA.id)!.note).toBe('Remote highlight note');
    expect(devA.conflicts.get(hlConflict.conflictId)!.resolved).toBe(true);
    expect(devA.outbox.size).toBe(1);
    const hlOp = Array.from(devA.outbox.values())[0];
    expect(hlOp.entityType).toBe('highlight');
    expect(hlOp.payload.data?.isConflictResolution).toBe(true);
    expect(hlOp.payload.data?.note).toBe('Remote highlight note');

    await devA.engine.syncNow();
    await devB.engine.syncNow();
    expect(devB.highlights.get(hlA.id)!.note).toBe('Remote highlight note');
    expect(devB.conflicts.size).toBe(0);

    // Unpaired device still resolves locally and marks resolved without queueing outbox ops
    const unpaired = createFakeDevice({ name: 'Unpaired-L16', fetchImpl: relayFetch, now: () => clockMs });
    const localBook = makeBook('book-l16-local', BOOK_SHA);
    localBook.personalNotes = 'Draft 1';
    unpaired.books.set(localBook.id, localBook);
    unpaired.conflicts.set('c-unpaired', {
      conflictId: 'c-unpaired',
      entityType: 'book_notes',
      entityKey: `book_notes:${BOOK_SHA}`,
      bookSha256: BOOK_SHA,
      localText: 'Draft 1',
      remoteText: 'Draft 2',
      localHlc: `${clockMs}-0001-local`,
      remoteHlc: `${clockMs}-0001-dev-other`,
      remoteDeviceId: 'dev-other',
      detectedAt: clockMs,
      resolved: false,
    });
    await unpaired.engine.resolveConflict('c-unpaired', 'use_remote');
    expect(unpaired.books.get(localBook.id)!.personalNotes).toBe('Draft 2');
    expect(unpaired.conflicts.get('c-unpaired')!.resolved).toBe(true);
    expect(unpaired.outbox.size).toBe(0);
  });
});
