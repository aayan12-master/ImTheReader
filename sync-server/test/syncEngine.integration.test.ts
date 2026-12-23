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
  PairedDeviceRecord,
  SyncAppliedOpRecord,
  SyncConflictRecord,
  SyncOutboxItem,
  SyncPendingBookRecord,
  SyncStateRecord,
  SyncTombstoneRecord,
} from '../../src/types/sync';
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

  const claim = await joiner.engine.claimPairingAsJoiner({
    serverUrl: RELAY_URL,
    code: init.code,
    deviceName: joiner.name,
  });
  advanceClock(500);

  const status = await initiator.engine.pollInitiatorPairingStatus();
  expect(status.status).toBe('claimed');
  expect(status.sasCode).toBe(claim.sasCode);

  // Must refuse approval if SAS confirmation is false
  await expect(
    initiator.engine.approvePairing({ sasConfirmed: false })
  ).rejects.toThrow(/6-digit/);

  await initiator.engine.approvePairing({ sasConfirmed: true });
  advanceClock(500);

  const res = await joiner.engine.pollJoinerPairingResult();
  expect(res).toBe('approved');
  advanceClock(500);

  // One more pass so initiator receives joiner's encrypted device_meta (long-term ECDH key + name)
  await initiator.engine.syncNow();
  await joiner.engine.syncNow();

  return { sasA: status.sasCode!, sasB: claim.sasCode };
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
});
