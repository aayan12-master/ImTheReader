import { describe, expect, it } from 'vitest';
import { compareHlc, createHlcGenerator, formatHlc, parseHlc } from '../hlc';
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
  normalizePairingCode,
  signSyncRequest,
  unwrapSyncKeyForEpochRotation,
  unwrapSyncKeyWithKey,
  verifySyncRequestSignature,
  wrapSyncKeyForEpochRotation,
  wrapSyncKeyWithKey,
} from '../crypto';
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
} from '../merge';
import { applyImTheReaderSchemaUpgrade } from '../../storage/db';
import { SYNC_MAX_PACKET_BYTES, type SyncOperationPayload } from '../../types/sync';
import type { BookRecord, Bookmark, Highlight, ReadingSession } from '../../types';

describe('Phase 2A — Hybrid Logical Clock (HLC)', () => {
  it('formats, parses, orders, and advances deterministically across clock skew', () => {
    const a = formatHlc(1700000000000, 0, 'dev-a');
    const b = formatHlc(1700000000000, 1, 'dev-a');
    const c = formatHlc(1700000000000, 1, 'dev-b');
    expect(parseHlc(a)).toEqual({ ts: 1700000000000, counter: 0, deviceId: 'dev-a' });
    expect(parseHlc('malformed')).toBeNull();
    expect(compareHlc(a, b)).toBe(-1);
    expect(compareHlc(b, c)).toBe(-1);
    expect(compareHlc(c, c)).toBe(0);

    const gen = createHlcGenerator('dev-a');
    const t1 = gen.tick(1000);
    const t2 = gen.tick(900); // local wall clock stepped backwards
    expect(compareHlc(t2, t1)).toBe(1);

    const futureRemote = formatHlc(5000, 3, 'dev-b');
    const t3 = gen.receive(futureRemote, 1200);
    expect(compareHlc(t3, futureRemote)).toBe(1);
    expect(parseHlc(t3)?.ts).toBe(5000);
  });
});

describe('Phase 2A — Web Crypto Pairing & E2EE Primitives', () => {
  it('generates non-extractable identity private keys and valid Crockford pairing codes', async () => {
    const keys = await generateDeviceIdentityKeys();
    expect(keys.signPrivateKey.extractable).toBe(false);
    expect(keys.ecdhPrivateKey.extractable).toBe(false);
    expect(keys.signPublicJwk.kty).toBe('EC');
    expect(keys.ecdhPublicJwk.kty).toBe('EC');

    const code = generatePairingCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    const norm = normalizePairingCode(code.toLowerCase().replace('-', ' '));
    expect(norm).toHaveLength(8);
    expect(await computePairingLookupId(code)).toBe(await computePairingLookupId(norm));
    expect(() => normalizePairingCode('short')).toThrow();
  });

  it('completes ECDH pairing handshake with matching 6-digit SAS and rejects wrong code or tampered AAD', async () => {
    const code = generatePairingCode();
    const lookupId = await computePairingLookupId(code);
    const syncKey = await generateSyncGroupKey();
    const ephA = await generateEphemeralEcdhKeyPair();
    const ephB = await generateEphemeralEcdhKeyPair();

    const sasA = await derivePairingSasCode({
      ephemeralPrivateKey: ephA.privateKey,
      peerEphemeralPubJwk: ephB.publicJwk,
      initiatorPubJwk: ephA.publicJwk,
      claimerPubJwk: ephB.publicJwk,
    });
    const sasB = await derivePairingSasCode({
      ephemeralPrivateKey: ephB.privateKey,
      peerEphemeralPubJwk: ephA.publicJwk,
      initiatorPubJwk: ephA.publicJwk,
      claimerPubJwk: ephB.publicJwk,
    });
    expect(sasA).toMatch(/^\d{6}$/);
    expect(sasA).toBe(sasB);

    const wrapA = await derivePairingWrapKey({
      ephemeralPrivateKey: ephA.privateKey,
      peerEphemeralPubJwk: ephB.publicJwk,
      rawCode: code,
      lookupId,
    });
    const wrapB = await derivePairingWrapKey({
      ephemeralPrivateKey: ephB.privateKey,
      peerEphemeralPubJwk: ephA.publicJwk,
      rawCode: code,
      lookupId,
    });

    const bundle = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: wrapA,
      purpose: 'pair_wrap',
      contextId: 'pair-1',
      fromDeviceId: 'dev-a',
      toDeviceId: 'dev-b',
      keyEpoch: 1,
    });

    const unwrapped = await unwrapSyncKeyWithKey({
      bundle,
      wrapKey: wrapB,
      expectedPurpose: 'pair_wrap',
      expectedContextId: 'pair-1',
      expectedFromDeviceId: 'dev-a',
      expectedToDeviceId: 'dev-b',
      expectedKeyEpoch: 1,
    });

    // Ensure unwrapped key decrypts data encrypted by original syncKey
    const payload: SyncOperationPayload = {
      opId: 'op-1',
      senderDeviceId: 'dev-a',
      deviceSeq: 1,
      hlc: formatHlc(1700000000000, 0, 'dev-a'),
      entityType: 'highlight',
      entityId: 'hl-1',
      bookSha256: 'a'.repeat(64),
      action: 'upsert',
      data: { note: 'Encrypted check', quote: 'Calm morning' },
    };
    const packet = await encryptSyncPayload({
      payload,
      syncKey,
      groupId: 'grp-1',
      keyEpoch: 1,
    });
    const decrypted = await decryptSyncPayload({
      packet,
      syncKey: unwrapped,
      expectedGroupId: 'grp-1',
    });
    expect(decrypted).toEqual(payload);

    // Wrong pairing code cannot unwrap
    const wrongWrap = await derivePairingWrapKey({
      ephemeralPrivateKey: ephB.privateKey,
      peerEphemeralPubJwk: ephA.publicJwk,
      rawCode: '0000-0000',
      lookupId,
    });
    await expect(
      unwrapSyncKeyWithKey({
        bundle,
        wrapKey: wrongWrap,
        expectedPurpose: 'pair_wrap',
        expectedContextId: 'pair-1',
        expectedFromDeviceId: 'dev-a',
        expectedToDeviceId: 'dev-b',
        expectedKeyEpoch: 1,
      })
    ).rejects.toThrow();

    // Tampered AAD or groupId rejected
    await expect(
      decryptSyncPayload({
        packet,
        syncKey,
        expectedGroupId: 'grp-evil',
      })
    ).rejects.toThrow();
    await expect(
      decryptSyncPayload({
        packet: { ...packet, deviceSeq: 999 },
        syncKey,
        expectedGroupId: 'grp-1',
      })
    ).rejects.toThrow();
  });

  it('uses fresh IV per packet, enforces 256 KB packet cap, verifies ECDSA signatures, and rotates epoch keys excluding revoked peers', async () => {
    const syncKey = await generateSyncGroupKey();
    const basePayload: SyncOperationPayload = {
      opId: 'op-2',
      senderDeviceId: 'dev-a',
      deviceSeq: 2,
      hlc: formatHlc(1700000000000, 1, 'dev-a'),
      entityType: 'book_progress',
      entityId: 'a'.repeat(64),
      action: 'upsert',
      data: { percentage: 42 },
    };

    const p1 = await encryptSyncPayload({ payload: basePayload, syncKey, groupId: 'g', keyEpoch: 1 });
    const p2 = await encryptSyncPayload({ payload: basePayload, syncKey, groupId: 'g', keyEpoch: 1 });
    expect(p1.iv).not.toBe(p2.iv);
    expect(p1.ciphertext).not.toBe(p2.ciphertext);

    const hugePayload: SyncOperationPayload = {
      ...basePayload,
      data: { blobLike: 'x'.repeat(SYNC_MAX_PACKET_BYTES) },
    };
    await expect(
      encryptSyncPayload({ payload: hugePayload, syncKey, groupId: 'g', keyEpoch: 1 })
    ).rejects.toThrow(/limit|cap/i);

    // ECDSA request signing
    const idA = await generateDeviceIdentityKeys();
    const sig = await signSyncRequest({
      privateKey: idA.signPrivateKey,
      method: 'POST',
      path: '/v1/sync/push',
      bodyText: '{"packets":[]}',
      timestampMs: 1700000000000,
      nonce: 'nonce-1',
    });
    expect(
      await verifySyncRequestSignature({
        publicJwk: idA.signPublicJwk,
        signatureBase64: sig,
        method: 'POST',
        path: '/v1/sync/push',
        bodyText: '{"packets":[]}',
        timestampMs: 1700000000000,
        nonce: 'nonce-1',
      })
    ).toBe(true);
    expect(
      await verifySyncRequestSignature({
        publicJwk: idA.signPublicJwk,
        signatureBase64: sig,
        method: 'POST',
        path: '/v1/sync/push',
        bodyText: '{"packets":[1]}',
        timestampMs: 1700000000000,
        nonce: 'nonce-1',
      })
    ).toBe(false);

    // Key epoch rotation: dev-b can unwrap epoch 2, revoked dev-c cannot
    const idB = await generateDeviceIdentityKeys();
    const idC = await generateDeviceIdentityKeys();
    const epoch2Key = await generateSyncGroupKey();
    const wrappedForB = await wrapSyncKeyForEpochRotation({
      newSyncKey: epoch2Key,
      peerIdentityEcdhPubJwk: idB.ecdhPublicJwk,
      fromDeviceId: 'dev-a',
      toDeviceId: 'dev-b',
      newKeyEpoch: 2,
    });
    const unwrappedB = await unwrapSyncKeyForEpochRotation({
      bundle: wrappedForB,
      myIdentityEcdhPrivateKey: idB.ecdhPrivateKey,
      expectedFromDeviceId: 'dev-a',
      myDeviceId: 'dev-b',
      expectedNewKeyEpoch: 2,
    });
    expect(unwrappedB).toBeTruthy();

    await expect(
      unwrapSyncKeyForEpochRotation({
        bundle: wrappedForB,
        myIdentityEcdhPrivateKey: idC.ecdhPrivateKey,
        expectedFromDeviceId: 'dev-a',
        myDeviceId: 'dev-b',
        expectedNewKeyEpoch: 2,
      })
    ).rejects.toThrow();
  });
});

describe('Phase 2A — Deterministic Merge, Conflict, Tombstone & Safety Primitives', () => {
  const sha = 'b'.repeat(64);
  const sampleBook: BookRecord = {
    id: 'local-book-1',
    title: 'Original Title',
    author: 'Author',
    description: 'Local desc',
    categories: ['Imported'],
    format: 'epub',
    fileSize: 5000,
    contentSha256: sha,
    coverDataUrl: 'data:image/png;base64,LOCAL',
    epubLocationsCache: '{"cached":true}',
    status: 'currently_reading',
    isFavorite: false,
    personalNotes: 'Note A',
    addedAt: 1000,
    progress: { percentage: 30, cfi: 'epubcfi(/6/2!/4/2/1:0)' },
    readingSeconds: 120,
  };

  it('rejects forbidden binary/full-text keys and oversized quotes', () => {
    expect(() => assertNoForbiddenSyncData({ buffer: new ArrayBuffer(8) })).toThrow(/buffer/);
    expect(() => assertNoForbiddenSyncData({ nested: { coverDataUrl: 'x' } })).toThrow(/coverDataUrl/);
    expect(() => assertNoForbiddenSyncData({ quote: 'q'.repeat(5000) })).toThrow(/cap/);
    expect(() =>
      assertNoForbiddenSyncData({ quote: 'Valid excerpt', note: 'My thought' })
    ).not.toThrow();
  });

  it('merges progress and metadata safely while preserving local-only fields', () => {
    const h1 = formatHlc(1000, 0, 'dev-a');
    const h2 = formatHlc(2000, 0, 'dev-b');

    const invalid = mergeBookProgress({
      local: sampleBook.progress,
      localHlc: h1,
      localStatus: sampleBook.status,
      remote: { percentage: 150 },
      remoteHlc: h2,
      format: 'epub',
    });
    expect(invalid.applied).toBe(false);

    const valid = mergeBookProgress({
      local: sampleBook.progress,
      localHlc: h1,
      localStatus: sampleBook.status,
      remote: { percentage: 99, cfi: 'epubcfi(/6/8!/4/2/1:0)' },
      remoteHlc: h2,
      format: 'epub',
    });
    expect(valid.applied).toBe(true);
    expect(valid.status).toBe('completed');
    expect(valid.largeJumpDelta).toBe(69);

    const meta = mergeBookMeta({
      local: sampleBook,
      localHlc: h1,
      remote: { title: 'Updated Title', isFavorite: true },
      remoteHlc: h2,
    });
    expect(meta.applied).toBe(true);
    expect(meta.book.id).toBe('local-book-1');
    expect(meta.book.coverDataUrl).toBe('data:image/png;base64,LOCAL');
    expect(meta.book.epubLocationsCache).toBe('{"cached":true}');
    expect(meta.book.isFavorite).toBe(true);
  });

  it('preserves concurrent divergent note edits inside syncConflicts without silent loss', () => {
    const h1 = formatHlc(1000, 0, 'dev-a');
    const h2 = formatHlc(2000, 0, 'dev-b');
    const res = mergeConcurrentText({
      entityType: 'book_notes',
      entityKey: `book_notes:${sha}`,
      bookSha256: sha,
      localText: 'Thought written on laptop.',
      localHlc: h1,
      remoteText: 'Separate idea written on phone offline.',
      remoteHlc: h2,
      remoteDeviceId: 'dev-b',
      remoteDeviceName: 'Phone',
    });
    expect(res.text).toBe('Separate idea written on phone offline.');
    expect(res.conflict).toBeDefined();
    expect(res.conflict?.localText).toBe('Thought written on laptop.');
    expect(res.conflict?.remoteText).toBe('Separate idea written on phone offline.');

    // Superset extends cleanly with zero conflict
    const superset = mergeConcurrentText({
      entityType: 'book_notes',
      entityKey: `book_notes:${sha}`,
      bookSha256: sha,
      localText: 'Initial thought.',
      localHlc: h1,
      remoteText: 'Initial thought. Added conclusion.',
      remoteHlc: h2,
      remoteDeviceId: 'dev-b',
    });
    expect(superset.conflict).toBeUndefined();
    expect(superset.text).toBe('Initial thought. Added conclusion.');
  });

  it('deduplicates bookmarks/highlights, honors tombstones, sums per-device sessions, and guards local preferences', () => {
    const h1 = formatHlc(1000, 0, 'dev-a');
    const h2 = formatHlc(2000, 0, 'dev-b');
    const h3 = formatHlc(3000, 0, 'dev-a');

    const bm: Bookmark = {
      id: 'bm-1',
      bookId: 'local-book-1',
      title: 'Ch 1',
      location: { percentage: 10, cfi: 'epubcfi(/6/2!/4/2/1:0)' },
      createdAt: 1000,
    };
    expect(
      mergeBookmark({
        existing: [bm],
        localBookId: 'local-book-1',
        format: 'epub',
        incoming: { ...bm, id: 'bm-other-device' },
        incomingHlc: h2,
      }).action
    ).toBe('skip_duplicate');

    expect(
      mergeBookmark({
        existing: [],
        localBookId: 'local-book-1',
        format: 'epub',
        incoming: bm,
        incomingHlc: h1,
        tombstone: {
          key: buildTombstoneKey('bookmark', 'bm-1'),
          entityType: 'bookmark',
          entityId: 'bm-1',
          deletedHlc: h2,
          deletedAt: 2000,
          deletedByDeviceId: 'dev-b',
        },
      }).action
    ).toBe('skip_tombstoned');

    const hl: Highlight = {
      id: 'hl-1',
      bookId: 'local-book-1',
      quote: 'Quiet morning',
      note: 'Alpha',
      color: 'amber',
      customColor: '#EAB85D',
      styleId: 'style-vocabulary',
      purposeLabel: 'Vocabulary',
      createdAt: 1000,
      updatedAt: 1000,
      cfiRange: 'epubcfi(/6/2!/4/2,/1:0,/1:13)',
      locationLabel: 'Ch 1',
      percentage: 10,
    };
    const hlRes = mergeHighlight({
      existing: [hl],
      localBookId: 'local-book-1',
      bookSha256: sha,
      incoming: { ...hl, note: 'Beta', customColor: '#0EA5E9', purposeLabel: 'Evidence' },
      incomingHlc: h3,
      existingHlc: h1,
      remoteDeviceId: 'dev-a',
    });
    expect(hlRes.action).toBe('update');
    expect(hlRes.highlight?.customColor).toBe('#0EA5E9');
    expect(hlRes.conflict?.localText).toBe('Alpha');

    // Per-device daily sessions avoid replay double-counting and allow multi-device sums
    const sesA: ReadingSession = {
      id: buildPerDeviceSessionId(sha, '2026-12-23', 'dev-a'),
      bookId: 'local-book-1',
      dateKey: '2026-12-23',
      seconds: 600,
      startedAt: 1000,
      endedAt: 601000,
    };
    const sesB: ReadingSession = {
      id: buildPerDeviceSessionId(sha, '2026-12-23', 'dev-b'),
      bookId: 'local-book-1',
      dateKey: '2026-12-23',
      seconds: 300,
      startedAt: 2000,
      endedAt: 302000,
    };
    expect(
      mergeReadingSession({ existing: [sesA], localBookId: 'local-book-1', incoming: sesA, incomingHlc: h1 })
    ).toEqual({ action: 'skip', addedSeconds: 0 });
    expect(
      mergeReadingSession({ existing: [sesA], localBookId: 'local-book-1', incoming: sesB, incomingHlc: h2 })
        .addedSeconds
    ).toBe(300);

    // Highlight styles merge and delete cleanly
    const styleAdd = mergeHighlightStyle({
      styles: [],
      styleHlcMap: {},
      styleId: 's1',
      incoming: { id: 's1', label: 'Thesis', color: '#1F8A70', scope: 'passage' },
      action: 'upsert',
      incomingHlc: h1,
    });
    expect(styleAdd.styles).toHaveLength(1);
    const styleDel = mergeHighlightStyle({
      styles: styleAdd.styles,
      styleHlcMap: styleAdd.styleHlcMap,
      styleId: 's1',
      action: 'delete',
      incomingHlc: h2,
    });
    expect(styleDel.styles).toHaveLength(0);

    // Device-local preference keys are never overwritten by remote sync
    expect(mergePreferenceField({ fieldKey: 'libraryView', remoteHlc: h3 })).toBe('skip_local_only');
    expect(mergePreferenceField({ fieldKey: 'accessibility.largerTouchTargets', remoteHlc: h3 })).toBe(
      'skip_local_only'
    );
    expect(mergePreferenceField({ fieldKey: 'reader.fontSize', localHlc: h1, remoteHlc: h2 })).toBe('apply');
    expect(mergePreferenceField({ fieldKey: 'reader.fontSize', localHlc: h3, remoteHlc: h2 })).toBe('skip_stale');
  });

  it('performs additive v1 -> v2 schema upgrade creating all 7 sync stores without modifying v1 stores', () => {
    const existing = new Set(['books', 'bookFiles', 'bookmarks', 'highlights', 'sessions']);
    const created: Record<string, string[]> = {};
    const mockDb = {
      objectStoreNames: {
        contains: (name: string) => existing.has(name) || name in created,
      },
      createObjectStore: (name: string) => {
        created[name] = [];
        return {
          createIndex: (idx: string) => {
            created[name].push(idx);
          },
        };
      },
    };

    applyImTheReaderSchemaUpgrade(mockDb as unknown as Parameters<typeof applyImTheReaderSchemaUpgrade>[0], 1);
    expect(Object.keys(created).sort()).toEqual([
      'syncAppliedOps',
      'syncConflicts',
      'syncDevices',
      'syncOutbox',
      'syncPendingBooks',
      'syncState',
      'syncTombstones',
    ]);
    expect(created.syncOutbox).toEqual(['by-status', 'by-seq']);
    expect(created.syncAppliedOps).toEqual(['by-applied']);
    expect(created.syncTombstones).toEqual(['by-deleted']);
    expect(created.syncConflicts).toEqual(['by-entity']);
  });
});
