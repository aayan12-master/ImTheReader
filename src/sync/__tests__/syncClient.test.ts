import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../../storage/preferences';
import {
  appendPrefJournalEntries,
  applySyncablePrefField,
  diffSyncableSettings,
  readPrefJournal,
  removePrefJournalEntriesById,
  type SyncKeyValueStorage,
} from '../prefJournal';
import { buildSyncSessionIdForLocal, createBookNotesSyncOp } from '../syncEngine';
import { normalizeRelayBaseUrl, RelayTransport } from '../transport';
import {
  canonicalizeKeyRotationMessage,
  generateDeviceIdentityKeys,
  generateSyncGroupKey,
  normalizeKeyRotationBundles,
  signKeyRotationPayload,
  verifyKeyRotationSignature,
  verifySyncRequestSignature,
  wrapSyncKeyForEpochRotation,
} from '../crypto';

function createMemStorage(): SyncKeyValueStorage {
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

describe('Phase 2C Client Sync Utilities', () => {
  it('excludes libraryView and accessibility from preference journal diffs and coalesces updates', () => {
    const storage = createMemStorage();
    const next = {
      ...DEFAULT_APP_SETTINGS,
      libraryView: 'list' as const,
      accessibility: {
        ...DEFAULT_APP_SETTINGS.accessibility,
        largerTouchTargets: true,
        highContrastFocus: true,
      },
      reader: {
        ...DEFAULT_APP_SETTINGS.reader,
        fontSize: 22,
      },
      goals: {
        ...DEFAULT_APP_SETTINGS.goals,
        dailyMinutes: 45,
      },
    };

    const diffs = diffSyncableSettings(DEFAULT_APP_SETTINGS, next);
    expect(diffs).toEqual([
      { kind: 'preference', fieldKey: 'reader.fontSize', value: 22 },
      { kind: 'preference', fieldKey: 'goals.dailyMinutes', value: 45 },
    ]);

    appendPrefJournalEntries(diffs, 1000, storage);
    appendPrefJournalEntries(
      [{ kind: 'preference', fieldKey: 'reader.fontSize', value: 24 }],
      2000,
      storage
    );

    const journal = readPrefJournal(storage);
    expect(journal).toHaveLength(2);
    expect(journal.find((e) => e.kind === 'preference' && e.fieldKey === 'reader.fontSize')).toMatchObject({
      value: 24,
    });

    // Device-local field cannot be applied remotely
    const untouched = applySyncablePrefField(DEFAULT_APP_SETTINGS, 'libraryView', 'list');
    expect(untouched.libraryView).toBe('grid');

    // Removing drained entries leaves nothing behind
    removePrefJournalEntriesById(
      journal.map((e) => e.id),
      storage
    );
    expect(readPrefJournal(storage)).toHaveLength(0);
  });

  it('enforces HTTPS relay URLs (allowing localhost for dev) and signs exact URL.pathname', async () => {
    expect(() => normalizeRelayBaseUrl('http://relay.example.com')).toThrow(/HTTPS/);
    expect(normalizeRelayBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(normalizeRelayBaseUrl('https://relay.example.com///')).toBe('https://relay.example.com');

    const keys = await generateDeviceIdentityKeys();
    let capturedHeaders: Headers | null = null;
    let capturedUrl = '';
    const transport = new RelayTransport({
      baseUrl: 'https://relay.example.com',
      now: () => 1_766_500_000_000,
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({ packets: [], hasMore: false, retentionGap: false, currentKeyEpoch: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    await transport.pullPackets({ deviceId: 'dev-client-001', signPrivateKey: keys.signPrivateKey }, 15);
    expect(capturedUrl).toBe('https://relay.example.com/v1/sync/pull?limit=15');
    expect(capturedHeaders).not.toBeNull();
    const ok = await verifySyncRequestSignature({
      publicJwk: keys.signPublicJwk,
      signatureBase64: capturedHeaders!.get('X-Sync-Signature')!,
      method: 'GET',
      path: '/v1/sync/pull',
      bodyText: '',
      timestampMs: Number(capturedHeaders!.get('X-Sync-Timestamp')),
      nonce: capturedHeaders!.get('X-Sync-Nonce')!,
    });
    expect(ok).toBe(true);
  });

  it('maps local and remote reading session IDs deterministically per device', () => {
    const sha = 'a'.repeat(64);
    expect(
      buildSyncSessionIdForLocal(
        {
          id: 'ses-bookA-2026-12-23',
          bookId: 'bookA',
          dateKey: '2026-12-23',
          seconds: 120,
          startedAt: 1,
          endedAt: 2,
        },
        sha,
        'dev-a'
      )
    ).toBe(`ses-${sha}-2026-12-23-dev-a`);

    expect(
      buildSyncSessionIdForLocal(
        {
          id: 'ses-bookA-2026-12-23-dev-b',
          bookId: 'bookA',
          dateKey: '2026-12-23',
          seconds: 180,
          startedAt: 1,
          endedAt: 2,
        },
        sha,
        'dev-a'
      )
    ).toBe(`ses-${sha}-2026-12-23-dev-b`);

    expect(
      buildSyncSessionIdForLocal(
        {
          id: 'ses-manual-uuid-123',
          bookId: 'bookA',
          dateKey: '2026-12-23',
          seconds: 600,
          startedAt: 1,
          endedAt: 2,
          isManual: true,
        },
        sha,
        'dev-a'
      )
    ).toBe('ses-manual-uuid-123');
  });

  it('skips sync outbox queueing when personal notes exceed the 64 KB cap without throwing', () => {
    const overs = 'x'.repeat(65 * 1024);
    const op = createBookNotesSyncOp(
      {
        id: 'book-1',
        title: 'Long Notes',
        author: 'A',
        description: '',
        categories: [],
        format: 'txt',
        fileSize: 100,
        contentSha256: 'b'.repeat(64),
        status: 'currently_reading',
        isFavorite: false,
        personalNotes: overs,
        addedAt: 1,
        progress: { percentage: 10 },
        readingSeconds: 0,
      },
      overs
    );
    expect(op).toBeNull();
  });

  it('signs and verifies canonical key-rotation payloads and rejects tampering or invalid keys', async () => {
    const sender = await generateDeviceIdentityKeys();
    const attacker = await generateDeviceIdentityKeys();
    const peer = await generateDeviceIdentityKeys();
    const newSyncKey = await generateSyncGroupKey();

    const bundleB = await wrapSyncKeyForEpochRotation({
      newSyncKey,
      peerIdentityEcdhPubJwk: peer.ecdhPublicJwk,
      fromDeviceId: 'dev-sender',
      toDeviceId: 'dev-peer-b',
      newKeyEpoch: 2,
    });
    const bundleC = await wrapSyncKeyForEpochRotation({
      newSyncKey,
      peerIdentityEcdhPubJwk: peer.ecdhPublicJwk,
      fromDeviceId: 'dev-sender',
      toDeviceId: 'dev-peer-c',
      newKeyEpoch: 2,
    });

    const fields = {
      groupId: 'grp-h1-test-1234',
      senderDeviceId: 'dev-sender',
      opId: 'op-rot-h1-1',
      deviceSeq: 7,
      hlc: '1766500000000-00001-dev-sender',
      oldKeyEpoch: 1,
      newKeyEpoch: 2,
      bundles: { 'dev-peer-c': bundleC, 'dev-peer-b': bundleB },
    };

    // Canonical serialization is invariant to object key insertion order.
    const reordered = {
      ...fields,
      bundles: { 'dev-peer-b': bundleB, 'dev-peer-c': bundleC },
    };
    expect(canonicalizeKeyRotationMessage(fields)).toBe(
      canonicalizeKeyRotationMessage(reordered)
    );

    const sig = await signKeyRotationPayload({
      privateKey: sender.signPrivateKey,
      fields,
    });

    expect(
      await verifyKeyRotationSignature({
        publicJwk: sender.signPublicJwk,
        signatureBase64: sig,
        fields: reordered,
      })
    ).toBe(true);

    // Reject missing/malformed signatures, wrong key, and private JWK fields
    expect(
      await verifyKeyRotationSignature({ publicJwk: sender.signPublicJwk, signatureBase64: undefined, fields })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({ publicJwk: sender.signPublicJwk, signatureBase64: 'not-base64!!!', fields })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({ publicJwk: attacker.signPublicJwk, signatureBase64: sig, fields })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({
        publicJwk: { ...sender.signPublicJwk, d: 'fake-private' },
        signatureBase64: sig,
        fields,
      })
    ).toBe(false);

    // Reject tampered group, sender, epoch, opId, or bundle ciphertext
    expect(
      await verifyKeyRotationSignature({
        publicJwk: sender.signPublicJwk,
        signatureBase64: sig,
        fields: { ...fields, groupId: 'grp-other-9999' },
      })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({
        publicJwk: sender.signPublicJwk,
        signatureBase64: sig,
        fields: { ...fields, senderDeviceId: 'dev-spoofed' },
      })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({
        publicJwk: sender.signPublicJwk,
        signatureBase64: sig,
        fields: { ...fields, newKeyEpoch: 3 },
      })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({
        publicJwk: sender.signPublicJwk,
        signatureBase64: sig,
        fields: { ...fields, oldKeyEpoch: 2 },
      })
    ).toBe(false);
    expect(
      await verifyKeyRotationSignature({
        publicJwk: sender.signPublicJwk,
        signatureBase64: sig,
        fields: {
          ...fields,
          bundles: {
            ...fields.bundles,
            'dev-peer-b': { ...bundleB, ciphertext: `${bundleB.ciphertext.slice(0, -4)}AAAA` },
          },
        },
      })
    ).toBe(false);

    // Reject bundles embedding private key material `d`
    expect(
      normalizeKeyRotationBundles({
        'dev-peer-b': {
          ...bundleB,
          ephemeralPubJwk: { ...bundleB.ephemeralPubJwk, d: 'should-fail' },
        },
      })
    ).toBeNull();

    // F12: Reject bundles declaring private key_ops on ephemeralPubJwk
    expect(
      normalizeKeyRotationBundles({
        'dev-peer-b': {
          ...bundleB,
          ephemeralPubJwk: { ...bundleB.ephemeralPubJwk, key_ops: ['deriveBits'] },
        },
      })
    ).toBeNull();

    // F12: Reject bundles where recipient map key does not match bundle.toDeviceId
    expect(
      normalizeKeyRotationBundles({
        'dev-other-peer': bundleB,
      })
    ).toBeNull();
  });
});
