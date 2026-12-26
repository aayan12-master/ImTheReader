import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  canonicalizePairingRevealAMessage,
  canonicalizePairingTranscript,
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
  signCanonicalMessage,
  signSyncRequest,
  unwrapSyncKeyForEpochRotation,
  unwrapSyncKeyWithKey,
  wrapSyncKeyForEpochRotation,
  wrapSyncKeyWithKey,
  type DeviceIdentityKeys,
} from '../../src/sync/crypto.ts';
import {
  PAIRING_PROTOCOL_VERSION,
  type EncryptedSyncPacket,
  type PairingRevealA,
  type PairingTranscriptFields,
  type SyncOperationPayload,
  type WrappedKeyBundle,
} from '../../src/types/sync.ts';
import { runCleanup } from '../src/cleanup.ts';
import {
  INACTIVE_SOLO_GROUP_RETENTION_TTL_MS,
  LAST_SEEN_THROTTLE_MS,
  MAX_DEVICES_PER_GROUP,
  MAX_FANOUT_STATEMENTS_PER_BATCH,
  MAX_GROUP_MAILBOX_BYTES,
  MAX_PACKET_CIPHERTEXT_BYTES,
  PACKET_RETENTION_TTL_MS,
  PAIR_CODE_TTL_MS,
  REQUEST_CLOCK_SKEW_MS,
  REVOKED_DEVICE_RETENTION_TTL_MS,
  type Env,
} from '../src/env.ts';
import { handleRelayRequest } from '../src/index.ts';
import { validateWrappedBundleJson } from '../src/validation.ts';
import { createTestD1, type TestD1Harness } from './d1SqliteAdapter.ts';

const ORIGIN = 'https://imthereader.example.com';
const BASE_URL = 'https://relay.imthereader.example.com';

interface TestDevice {
  deviceId: string;
  keys: DeviceIdentityKeys;
}

async function makeDevice(label: string): Promise<TestDevice> {
  return {
    deviceId: `dev-${label}-${crypto.randomUUID().slice(0, 8)}`,
    keys: await generateDeviceIdentityKeys(),
  };
}

async function signedFetch(params: {
  env: Env;
  device: TestDevice;
  method: 'GET' | 'POST';
  path: string; // may include query string
  body?: unknown;
  nowMs?: number;
  origin?: string;
  ip?: string;
  nonce?: string;
  timestampMs?: number;
  rawBodyOverride?: string;
  contentType?: string;
}): Promise<Response> {
  const url = new URL(`${BASE_URL}${params.path}`);
  const nowMs = params.nowMs ?? Date.now();
  const timestampMs = params.timestampMs ?? nowMs;
  const nonce = params.nonce ?? `nonce-${crypto.randomUUID()}`;
  const rawBody =
    params.rawBodyOverride ??
    (params.body !== undefined ? JSON.stringify(params.body) : '');

  const signature = await signSyncRequest({
    privateKey: params.device.keys.signPrivateKey,
    method: params.method,
    path: url.pathname,
    bodyText: rawBody,
    timestampMs,
    nonce,
  });

  const headers = new Headers();
  if (params.origin !== undefined) headers.set('Origin', params.origin);
  else headers.set('Origin', ORIGIN);
  headers.set('CF-Connecting-IP', params.ip ?? '203.0.113.10');
  headers.set('X-Sync-Device-Id', params.device.deviceId);
  headers.set('X-Sync-Timestamp', String(timestampMs));
  headers.set('X-Sync-Nonce', nonce);
  headers.set('X-Sync-Signature', signature);

  if (params.method === 'POST') {
    headers.set('Content-Type', params.contentType ?? 'application/json');
  }

  const req = new Request(url.toString(), {
    method: params.method,
    headers,
    body: params.method === 'POST' ? rawBody : undefined,
  });

  return handleRelayRequest(req, params.env, nowMs);
}

async function pairTwoDevices(params: {
  env: Env;
  initiator: TestDevice;
  joiner: TestDevice;
  groupId: string;
  syncKey: CryptoKey;
  keyEpoch: number;
  nowMs: number;
  ipInit?: string;
  ipClaim?: string;
}): Promise<{ pairingId: string; code: string; lookupId: string; joinerSyncKey: CryptoKey; sasA: string; sasB: string }> {
  const code = generatePairingCode();
  const lookupId = await computePairingLookupId(code);
  const ephA = await generateEphemeralEcdhKeyPair();
  const nonceA = generatePairingNonce();
  const commitA = await computePairingCommitA({
    groupId: params.groupId,
    initiatorDeviceId: params.initiator.deviceId,
    pubSignA: params.initiator.keys.signPublicJwk,
    idEcdhPubA: params.initiator.keys.ecdhPublicJwk,
    ePubA: ephA.publicJwk,
    nonceA,
  });

  const initRes = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'POST',
    path: '/v1/pair/init',
    nowMs: params.nowMs,
    ip: params.ipInit ?? '203.0.113.1',
    body: {
      v: PAIRING_PROTOCOL_VERSION,
      lookupId,
      groupId: params.groupId,
      commitA,
      pubSignA: params.initiator.keys.signPublicJwk,
    },
  });
  expect(initRes.status).toBe(201);
  const initJson = (await initRes.json()) as { v: number; pairingId: string; expiresAt: number };
  expect(initJson.v).toBe(PAIRING_PROTOCOL_VERSION);

  const ephB = await generateEphemeralEcdhKeyPair();
  const nonceB = generatePairingNonce();
  const commitB = await computePairingCommitB({
    claimerDeviceId: params.joiner.deviceId,
    pubSignB: params.joiner.keys.signPublicJwk,
    idEcdhPubB: params.joiner.keys.ecdhPublicJwk,
    ePubB: ephB.publicJwk,
    nonceB,
  });
  const claimRes = await signedFetch({
    env: params.env,
    device: params.joiner,
    method: 'POST',
    path: '/v1/pair/claim',
    nowMs: params.nowMs + 1000,
    ip: params.ipClaim ?? '203.0.113.2',
    body: {
      v: PAIRING_PROTOCOL_VERSION,
      lookupId,
      commitB,
      pubSignB: params.joiner.keys.signPublicJwk,
    },
  });
  expect(claimRes.status).toBe(200);
  const claimJson = (await claimRes.json()) as {
    v: number;
    pairingId: string;
    groupId: string;
    initiatorDeviceId: string;
    commitA: string;
    pubSignA: JsonWebKey;
  };
  expect(claimJson.v).toBe(PAIRING_PROTOCOL_VERSION);
  expect(claimJson.pairingId).toBe(initJson.pairingId);
  expect(claimJson.commitA).toBe(commitA);

  const status1Res = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'GET',
    path: `/v1/pair/${initJson.pairingId}/status`,
    nowMs: params.nowMs + 1500,
  });
  expect(status1Res.status).toBe(200);
  const status1 = (await status1Res.json()) as {
    v: number;
    status: string;
    claimerDeviceId: string;
    commitB: string;
    pubSignB: JsonWebKey;
  };
  expect(status1.v).toBe(PAIRING_PROTOCOL_VERSION);
  expect(status1.status).toBe('claimed');
  expect(status1.claimerDeviceId).toBe(params.joiner.deviceId);
  expect(status1.commitB).toBe(commitB);

  // Step 3: Initiator reveals (ePubA, idEcdhPubA, nonceA, sigA) after commitB is locked
  const sigA = await signCanonicalMessage({
    privateKey: params.initiator.keys.signPrivateKey,
    message: canonicalizePairingRevealAMessage({
      pairingId: initJson.pairingId,
      groupId: params.groupId,
      initiatorDeviceId: params.initiator.deviceId,
      claimerDeviceId: status1.claimerDeviceId,
      pubSignA: params.initiator.keys.signPublicJwk,
      pubSignB: status1.pubSignB,
      idEcdhPubA: params.initiator.keys.ecdhPublicJwk,
      commitA,
      commitB: status1.commitB,
      ePubA: ephA.publicJwk,
      nonceA,
    }),
  });
  const revealARes = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'POST',
    path: `/v1/pair/${initJson.pairingId}/reveal`,
    nowMs: params.nowMs + 1700,
    body: {
      v: PAIRING_PROTOCOL_VERSION,
      role: 'initiator',
      ePubA: ephA.publicJwk,
      idEcdhPubA: params.initiator.keys.ecdhPublicJwk,
      nonceA,
      sigA,
    },
  });
  expect(revealARes.status).toBe(200);

  // Device B polls before approval -> pending + revealA
  const pendingRes = await signedFetch({
    env: params.env,
    device: params.joiner,
    method: 'GET',
    path: `/v1/pair/${initJson.pairingId}/result`,
    nowMs: params.nowMs + 1900,
  });
  expect(pendingRes.status).toBe(200);
  const pendingJson = (await pendingRes.json()) as {
    v: number;
    status: string;
    stage: string;
    revealA: PairingRevealA;
  };
  expect(pendingJson.v).toBe(PAIRING_PROTOCOL_VERSION);
  expect(pendingJson.status).toBe('pending');
  expect(pendingJson.stage).toBe('awaiting_claimer_reveal');

  const transcript: PairingTranscriptFields = {
    v: PAIRING_PROTOCOL_VERSION,
    pairingId: initJson.pairingId,
    groupId: params.groupId,
    initiatorDeviceId: params.initiator.deviceId,
    claimerDeviceId: params.joiner.deviceId,
    pubSignA: claimJson.pubSignA,
    pubSignB: status1.pubSignB,
    idEcdhPubA: pendingJson.revealA.idEcdhPubA,
    idEcdhPubB: params.joiner.keys.ecdhPublicJwk,
    commitA,
    commitB,
    ePubA: pendingJson.revealA.ePubA,
    ePubB: ephB.publicJwk,
    nonceA: pendingJson.revealA.nonceA,
    nonceB,
  };
  const transcriptHash = await computePairingTranscriptHash(transcript);

  // Step 4: Claimer reveals (ePubB, idEcdhPubB, nonceB, sigB) over full transcript
  const sigB = await signCanonicalMessage({
    privateKey: params.joiner.keys.signPrivateKey,
    message: canonicalizePairingTranscript(transcript),
  });
  const revealBRes = await signedFetch({
    env: params.env,
    device: params.joiner,
    method: 'POST',
    path: `/v1/pair/${initJson.pairingId}/reveal`,
    nowMs: params.nowMs + 2100,
    body: {
      v: PAIRING_PROTOCOL_VERSION,
      role: 'claimer',
      ePubB: ephB.publicJwk,
      idEcdhPubB: params.joiner.keys.ecdhPublicJwk,
      nonceB,
      sigB,
    },
  });
  expect(revealBRes.status).toBe(200);

  const status2Res = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'GET',
    path: `/v1/pair/${initJson.pairingId}/status`,
    nowMs: params.nowMs + 2300,
  });
  expect(status2Res.status).toBe(200);
  const status2 = (await status2Res.json()) as {
    status: string;
    revealB: { ePubB: JsonWebKey; nonceB: string; sigB: string };
  };
  expect(status2.revealB).toBeTruthy();

  // Both devices derive identical transcript-bound 6-digit SAS + wrap key
  const sasA = await derivePairingSasCode({
    ephemeralPrivateKey: ephA.privateKey,
    peerEphemeralPubJwk: status2.revealB.ePubB,
    transcript,
  });
  const sasB = await derivePairingSasCode({
    ephemeralPrivateKey: ephB.privateKey,
    peerEphemeralPubJwk: pendingJson.revealA.ePubA,
    transcript,
  });
  expect(sasA).toBe(sasB);
  expect(sasA).toMatch(/^\d{6}$/);

  const wrapKeyA = await derivePairingWrapKey({
    ephemeralPrivateKey: ephA.privateKey,
    peerEphemeralPubJwk: status2.revealB.ePubB,
    rawCode: code,
    lookupId,
    transcriptHash,
  });
  const wrapKeyB = await derivePairingWrapKey({
    ephemeralPrivateKey: ephB.privateKey,
    peerEphemeralPubJwk: pendingJson.revealA.ePubA,
    rawCode: code,
    lookupId,
    transcriptHash,
  });

  const wrappedBundle = await wrapSyncKeyWithKey({
    syncKey: params.syncKey,
    wrapKey: wrapKeyA,
    purpose: 'pair_wrap',
    contextId: initJson.pairingId,
    fromDeviceId: params.initiator.deviceId,
    toDeviceId: params.joiner.deviceId,
    keyEpoch: params.keyEpoch,
    version: PAIRING_PROTOCOL_VERSION,
    transcriptHash,
  });

  const rosterSig = await signSyncRequest({
    privateKey: params.initiator.keys.signPrivateKey,
    method: 'POST',
    path: `/roster/${params.groupId}`,
    bodyText: JSON.stringify([params.initiator.deviceId, params.joiner.deviceId]),
    timestampMs: params.nowMs + 3000,
    nonce: `roster-${crypto.randomUUID()}`,
  });

  const approveRes = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'POST',
    path: `/v1/pair/${initJson.pairingId}/approve`,
    nowMs: params.nowMs + 3000,
    body: {
      v: PAIRING_PROTOCOL_VERSION,
      claimerDeviceId: params.joiner.deviceId,
      claimerPubSignJwk: status1.pubSignB,
      wrappedBundle,
      rosterSig,
    },
  });
  expect(approveRes.status).toBe(200);

  const resultRes = await signedFetch({
    env: params.env,
    device: params.joiner,
    method: 'GET',
    path: `/v1/pair/${initJson.pairingId}/result`,
    nowMs: params.nowMs + 4000,
  });
  expect(resultRes.status).toBe(200);
  const resultJson = (await resultRes.json()) as {
    v: number;
    status: string;
    groupId: string;
    wrappedBundle: WrappedKeyBundle;
    keyEpoch: number;
  };
  expect(resultJson.v).toBe(PAIRING_PROTOCOL_VERSION);
  expect(resultJson.status).toBe('approved');
  expect(resultJson.groupId).toBe(params.groupId);

  const joinerSyncKey = await unwrapSyncKeyWithKey({
    bundle: resultJson.wrappedBundle,
    wrapKey: wrapKeyB,
    expectedPurpose: 'pair_wrap',
    expectedContextId: initJson.pairingId,
    expectedFromDeviceId: params.initiator.deviceId,
    expectedToDeviceId: params.joiner.deviceId,
    expectedKeyEpoch: resultJson.keyEpoch,
    expectedVersion: PAIRING_PROTOCOL_VERSION,
    expectedTranscriptHash: transcriptHash,
  });

  return { pairingId: initJson.pairingId, code, lookupId, joinerSyncKey, sasA, sasB };
}

function makePayload(
  senderDeviceId: string,
  seq: number,
  quote = 'Secret Malayalam excerpt മലയാളം'
): SyncOperationPayload {
  return {
    opId: `op-${crypto.randomUUID()}`,
    senderDeviceId,
    deviceSeq: seq,
    hlc: `${String(1700000000000 + seq).padStart(13, '0')}-00001-${senderDeviceId}`,
    entityType: 'highlight',
    entityId: `hl-${seq}`,
    bookSha256: 'a'.repeat(64),
    action: 'upsert',
    data: {
      quote,
      note: 'Private personal margin note — never plaintext on server',
      color: 'amber',
      chapterLabel: 'Chapter 10: Midnight Passage',
    },
  };
}

describe('ImTheReader Sync Relay (Cloudflare Workers + D1)', () => {
  let harness: TestD1Harness;
  let env: Env;
  const baseNow = 1_766_500_000_000;

  beforeEach(() => {
    harness = createTestD1();
    env = {
      DB: harness.db,
      ENVIRONMENT: 'production',
      ALLOWED_ORIGINS: ORIGIN,
      RATE_LIMIT_SALT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      PAIRING_LOOKUP_SECRET: '99887766554433221100aabbccddeeff99887766554433221100aabbccddeeff',
    };
  });

  afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
  });

  it('enforces health, HTTPS, CORS allowlist, Content-Type, bad paths, and fail-closed salt', async () => {
    const health = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/health`, { headers: { Origin: ORIGIN } }),
      env,
      baseNow
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      apiVersion: 1,
      pairingProtocolVersion: 2,
    });
    expect(health.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(health.headers.get('Cache-Control')).toBe('no-store');
    expect(health.headers.get('Strict-Transport-Security')).toContain('max-age=');

    const preflight = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/sync/push`, {
        method: 'OPTIONS',
        headers: { Origin: ORIGIN },
      }),
      env,
      baseNow
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('X-Sync-Signature');

    const badOrigin = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/health`, {
        headers: { Origin: 'https://evil.example' },
      }),
      env,
      baseNow
    );
    expect(badOrigin.status).toBe(403);

    const insecure = await handleRelayRequest(
      new Request('http://relay.imthereader.example.com/v1/health'),
      env,
      baseNow
    );
    expect(insecure.status).toBe(400);

    const badMethod = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/health`, { method: 'POST' }),
      env,
      baseNow
    );
    expect(badMethod.status).toBe(405);

    const badEncoding = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/%E0%A4%A/status`),
      env,
      baseNow
    );
    expect(badEncoding.status).toBe(400);

    const badCt = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      }),
      env,
      baseNow
    );
    expect(badCt.status).toBe(415);

    // Missing RATE_LIMIT_SALT (production) and mandatory PAIRING_LOOKUP_SECRET (every environment) must fail closed
    const devA = await makeDevice('a');
    const noSaltEnv: Env = { ...env, RATE_LIMIT_SALT: '', PAIRING_LOOKUP_SECRET: '' };
    const noSaltRes = await signedFetch({
      env: noSaltEnv,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId: 'grp-nosalt-01',
        commitA: 'a'.repeat(64),
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(noSaltRes.status).toBe(500);
  });

  it('completes full pairing with SAS match, single-delivery deletion, and minimal device roster', async () => {
    const devA = await makeDevice('a');
    const devB = await makeDevice('b');
    const groupId = 'grp-pair-flow-01';
    const syncKey = await generateSyncGroupKey();

    const { pairingId } = await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey,
      keyEpoch: 1,
      nowMs: baseNow,
    });

    // Pairing row deleted immediately after Device B retrieved result
    const secondResult = await signedFetch({
      env,
      device: devB,
      method: 'GET',
      path: `/v1/pair/${pairingId}/result`,
      nowMs: baseNow + 5000,
    });
    expect(secondResult.status).toBe(404);

    // Device list exposes zero plaintext device names or private keys
    const listRes = await signedFetch({
      env,
      device: devB,
      method: 'GET',
      path: '/v1/devices',
      nowMs: baseNow + 6000,
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      groupId: string;
      currentKeyEpoch: number;
      devices: Array<Record<string, unknown>>;
    };
    expect(listJson.groupId).toBe(groupId);
    expect(listJson.currentKeyEpoch).toBe(1);
    expect(listJson.devices).toHaveLength(2);
    for (const d of listJson.devices) {
      expect(d).not.toHaveProperty('name');
      expect((d.pubSignJwk as Record<string, unknown>)).not.toHaveProperty('d');
    }
  });

  it('rejects expired, reused, locked, cancelled, mismatched, and private-key pairing attempts', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const devA = await makeDevice('a');
    const devB = await makeDevice('b');
    const devC = await makeDevice('c');
    const groupId = 'grp-pair-sec-01';
    const ephA = await generateEphemeralEcdhKeyPair();
    const nonceA = generatePairingNonce();
    const commitA = await computePairingCommitA({
      groupId,
      initiatorDeviceId: devA.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      ePubA: ephA.publicJwk,
      nonceA,
    });

    // Private key scalar `d` must be rejected
    const badJwkRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        commitA,
        pubSignA: { ...devA.keys.signPublicJwk, d: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      },
    });
    expect(badJwkRes.status).toBe(400);

    // Valid init
    const code1 = generatePairingCode();
    const lookup1 = await computePairingLookupId(code1);
    const init1 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookup1,
        groupId,
        commitA,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(init1.status).toBe(201);
    const { pairingId: p1 } = (await init1.json()) as { pairingId: string };

    // Stored lookup_id MUST be server-secret HMAC, never raw client lookupId
    const storedRow = harness.raw
      .prepare('SELECT lookup_id FROM pairings WHERE pairing_id = ?')
      .get(p1) as { lookup_id: string };
    expect(storedRow.lookup_id).toMatch(/^[0-9a-f]{64}$/);
    expect(storedRow.lookup_id).not.toBe(lookup1);

    // Expired claim (> 5 min) -> 410
    const ephB = await generateEphemeralEcdhKeyPair();
    const nonceB = generatePairingNonce();
    const commitB = await computePairingCommitB({
      claimerDeviceId: devB.deviceId,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubB: devB.keys.ecdhPublicJwk,
      ePubB: ephB.publicJwk,
      nonceB,
    });
    const expiredClaim = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + PAIR_CODE_TTL_MS + 1,
      ip: '203.0.113.50',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookup1,
        commitB,
        pubSignB: devB.keys.signPublicJwk,
      },
    });
    expect(expiredClaim.status).toBe(410);

    // Reuse / lockout test: init code2, claim once with B, complete reveals, then test mismatch & lockout
    const code2 = generatePairingCode();
    const lookup2 = await computePairingLookupId(code2);
    const init2 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 1000,
      body: { v: PAIRING_PROTOCOL_VERSION, lookupId: lookup2, groupId, commitA },
    });
    expect(init2.status).toBe(201);
    const { pairingId: p2 } = (await init2.json()) as { pairingId: string };

    const firstClaim = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 2000,
      ip: '203.0.113.60',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookup2,
        commitB,
        pubSignB: devB.keys.signPublicJwk,
      },
    });
    expect(firstClaim.status).toBe(200);

    // Complete reveals so approve reaches claimer_mismatch check
    const sigA2 = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: canonicalizePairingRevealAMessage({
        pairingId: p2,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devB.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devB.keys.signPublicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        commitA,
        commitB,
        ePubA: ephA.publicJwk,
        nonceA,
      }),
    });
    expect(
      (
        await signedFetch({
          env,
          device: devA,
          method: 'POST',
          path: `/v1/pair/${p2}/reveal`,
          nowMs: baseNow + 2100,
          body: { v: PAIRING_PROTOCOL_VERSION, role: 'initiator', ePubA: ephA.publicJwk, idEcdhPubA: devA.keys.ecdhPublicJwk, nonceA, sigA: sigA2 },
        })
      ).status
    ).toBe(200);
    const sigB2 = await signCanonicalMessage({
      privateKey: devB.keys.signPrivateKey,
      message: canonicalizePairingTranscript({
        v: PAIRING_PROTOCOL_VERSION,
        pairingId: p2,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devB.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devB.keys.signPublicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        idEcdhPubB: devB.keys.ecdhPublicJwk,
        commitA,
        commitB,
        ePubA: ephA.publicJwk,
        ePubB: ephB.publicJwk,
        nonceA,
        nonceB,
      }),
    });
    expect(
      (
        await signedFetch({
          env,
          device: devB,
          method: 'POST',
          path: `/v1/pair/${p2}/reveal`,
          nowMs: baseNow + 2200,
          body: { v: PAIRING_PROTOCOL_VERSION, role: 'claimer', ePubB: ephB.publicJwk, idEcdhPubB: devB.keys.ecdhPublicJwk, nonceB, sigB: sigB2 },
        })
      ).status
    ).toBe(200);

    // Approve with mismatched key -> 409 claimer_mismatch
    const syncKey = await generateSyncGroupKey();
    const dummyWrap = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: syncKey,
      purpose: 'pair_wrap',
      contextId: p2,
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash: 'a'.repeat(64),
    });
    const dummySig = await signSyncRequest({
      privateKey: devA.keys.signPrivateKey,
      method: 'POST',
      path: '/roster',
      bodyText: '',
      timestampMs: baseNow,
      nonce: `r-${crypto.randomUUID()}`,
    });
    const badApprove = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${p2}/approve`,
      nowMs: baseNow + 2500,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        claimerDeviceId: devB.deviceId,
        claimerPubSignJwk: devC.keys.signPublicJwk, // wrong key!
        wrappedBundle: dummyWrap,
        rosterSig: dummySig,
      },
    });
    expect(badApprove.status).toBe(409);

    // Repeated duplicate claims hit 409 then 429 pairing_locked at attempt 5
    const commitC = await computePairingCommitB({
      claimerDeviceId: devC.deviceId,
      pubSignB: devC.keys.signPublicJwk,
      idEcdhPubB: devC.keys.ecdhPublicJwk,
      ePubB: ephB.publicJwk,
      nonceB,
    });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await signedFetch({
        env,
        device: devC,
        method: 'POST',
        path: '/v1/pair/claim',
        nowMs: baseNow + 3000 + i,
        ip: `203.0.113.${70 + i}`,
        body: { v: PAIRING_PROTOCOL_VERSION, lookupId: lookup2, commitB: commitC, pubSignB: devC.keys.signPublicJwk },
      });
      statuses.push(r.status);
    }
    expect(statuses).toEqual([409, 409, 409, 429]);

    // Cancel pairing deletes it immediately
    const cancelRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${p2}/cancel`,
      nowMs: baseNow + 4000,
    });
    expect(cancelRes.status).toBe(200);
    const afterCancel = await signedFetch({
      env,
      device: devA,
      method: 'GET',
      path: `/v1/pair/${p2}/status`,
      nowMs: baseNow + 4100,
    });
    expect(afterCancel.status).toBe(404);

    // Distributed D1 HMAC-IP rate limit blocks 11th claim in 10 min & stores zero raw IPs
    const attackerIp = '198.51.100.77';
    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const r = await signedFetch({
        env,
        device: devC,
        method: 'POST',
        path: '/v1/pair/claim',
        nowMs: baseNow + 5000 + i,
        ip: attackerIp,
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          lookupId: await computePairingLookupId(generatePairingCode()),
          commitB: commitC,
          pubSignB: devC.keys.signPublicJwk,
        },
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);

    const rateRows = harness.raw.prepare('SELECT bucket_key FROM ip_rate_limits').all() as Array<{
      bucket_key: string;
    }>;
    expect(rateRows.length).toBeGreaterThan(0);
    for (const row of rateRows) {
      expect(row.bucket_key).not.toContain('198.51.100.77');
      expect(row.bucket_key).toMatch(/^[0-9a-f]{64}$/);
    }

    // Edge RateLimit binding blocks requests immediately
    const limitedEnv: Env = {
      ...env,
      PAIR_RATE_LIMITER: { limit: async () => ({ success: false }) },
    };
    const edgeLimited = await signedFetch({
      env: limitedEnv,
      device: devC,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 6000,
      ip: '198.51.100.99',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        commitB: commitC,
        pubSignB: devC.keys.signPublicJwk,
      },
    });
    expect(edgeLimited.status).toBe(429);

    // Group hijack rejected: stranger trying to init existing groupId
    const hijack = await signedFetch({
      env,
      device: devC,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 7000,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        commitA: 'b'.repeat(64),
        pubSignA: devC.keys.signPublicJwk,
      },
    });
    expect(hijack.status).toBe(401);

    // Coarse error logs must never expose sensitive identifiers or IPs
    const combinedLogs = warnSpy.mock.calls.flat().join(' ');
    expect(combinedLogs).not.toContain(attackerIp);
    expect(combinedLogs).not.toContain(devA.deviceId);
    expect(combinedLogs).not.toContain(lookup1);
    expect(combinedLogs).not.toContain(p1);
  });

  it('rejects missing auth, unknown devices, bad signatures, clock skew, and nonce replays', async () => {
    const devA = await makeDevice('a');
    const devStranger = await makeDevice('stranger');
    const groupId = 'grp-auth-01';

    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        commitA: 'a'.repeat(64),
        pubSignA: devA.keys.signPublicJwk,
      },
    });

    // Missing headers
    const noAuth = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/devices`, { headers: { Origin: ORIGIN } }),
      env,
      baseNow
    );
    expect(noAuth.status).toBe(401);

    // Unknown device
    const unknown = await signedFetch({
      env,
      device: devStranger,
      method: 'GET',
      path: '/v1/devices',
      nowMs: baseNow,
    });
    expect(unknown.status).toBe(401);

    // Timestamp skew > 5 min
    const skewed = await signedFetch({
      env,
      device: devA,
      method: 'GET',
      path: '/v1/devices',
      nowMs: baseNow,
      timestampMs: baseNow - REQUEST_CLOCK_SKEW_MS - 1000,
    });
    expect(skewed.status).toBe(401);

    // Tampered body after signing
    const tampered = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/ack',
      nowMs: baseNow,
      body: { packetIds: ['pkt-a'] },
    });
    expect(tampered.status).toBe(200);

    const reqUrl = `${BASE_URL}/v1/sync/ack`;
    const badNonce = `tamper-${crypto.randomUUID()}`;
    const sig = await signSyncRequest({
      privateKey: devA.keys.signPrivateKey,
      method: 'POST',
      path: '/v1/sync/ack',
      bodyText: JSON.stringify({ packetIds: ['pkt-a'] }),
      timestampMs: baseNow,
      nonce: badNonce,
    });
    const tamperedRes = await handleRelayRequest(
      new Request(reqUrl, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          'X-Sync-Device-Id': devA.deviceId,
          'X-Sync-Timestamp': String(baseNow),
          'X-Sync-Nonce': badNonce,
          'X-Sync-Signature': sig,
        },
        body: JSON.stringify({ packetIds: ['pkt-TAMPERED'] }),
      }),
      env,
      baseNow
    );
    expect(tamperedRes.status).toBe(401);

    // Nonce replay detection
    const replayNonce = `replay-${crypto.randomUUID()}`;
    const first = await signedFetch({
      env,
      device: devA,
      method: 'GET',
      path: '/v1/devices',
      nowMs: baseNow,
      nonce: replayNonce,
    });
    expect(first.status).toBe(200);
    const second = await signedFetch({
      env,
      device: devA,
      method: 'GET',
      path: '/v1/devices',
      nowMs: baseNow + 100,
      nonce: replayNonce,
    });
    expect(second.status).toBe(401);
    expect(((await second.json()) as { error: string }).error).toBe('replay_detected');
  });

  it('tracks multi-device delivery until ALL recipients ACK, prevents plaintext storage, and is idempotent', async () => {
    const devA = await makeDevice('a');
    const devB = await makeDevice('b');
    const devC = await makeDevice('c');
    const groupId = 'grp-3dev-01';
    const syncKey = await generateSyncGroupKey();

    // Solo push stores zero rows
    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        commitA: 'c'.repeat(64),
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    const soloPkt = await encryptSyncPayload({
      payload: makePayload(devA.deviceId, 1),
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const soloRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 100,
      body: { packets: [soloPkt] },
    });
    expect(soloRes.status).toBe(200);
    expect(await soloRes.json()).toMatchObject({
      acceptedOpIds: [soloPkt.packetId],
      deliveredTo: 0,
    });
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get()).toEqual({ c: 0 });

    // Pair B and C into the group
    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey,
      keyEpoch: 1,
      nowMs: baseNow + 1000,
    });
    const { joinerSyncKey: syncKeyC } = await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devC,
      groupId,
      syncKey,
      keyEpoch: 1,
      nowMs: baseNow + 10_000,
    });

    const payload = makePayload(devA.deviceId, 2, 'UNIQUE_PLAINTEXT_SENTINEL_മലയാളം');
    const pkt = await encryptSyncPayload({
      payload,
      syncKey,
      groupId,
      keyEpoch: 1,
    });

    harness.resetQueryCount();
    const pushRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 20_000,
      body: { packets: [pkt] },
    });
    expect(pushRes.status).toBe(200);
    expect(await pushRes.json()).toEqual({
      acceptedOpIds: [pkt.packetId],
      rejectedOpIds: [],
      currentKeyEpoch: 1,
      deliveredTo: 2,
    });
    // Push fanout runs inside 1 atomic db.batch()
    expect(harness.queryCount()).toBe(1);

    // Zero plaintext in SQLite packet storage
    const storedRow = harness.raw
      .prepare('SELECT ciphertext, aad FROM packets WHERE packet_id = ?')
      .get(pkt.packetId) as { ciphertext: string; aad: string };
    expect(storedRow.ciphertext).not.toContain('UNIQUE_PLAINTEXT_SENTINEL');
    expect(storedRow.ciphertext).not.toContain('Chapter 10');
    expect(storedRow.aad).not.toContain('UNIQUE_PLAINTEXT_SENTINEL');

    // Duplicate push is idempotent
    const dupPush = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 21_000,
      body: { packets: [pkt] },
    });
    expect(dupPush.status).toBe(200);
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packet_deliveries').get()).toEqual({
      c: 2,
    });

    // B pulls (with query string) — does NOT delete packet
    const pullB = await signedFetch({
      env,
      device: devB,
      method: 'GET',
      path: '/v1/sync/pull?limit=10',
      nowMs: baseNow + 22_000,
    });
    expect(pullB.status).toBe(200);
    const pullBJson = (await pullB.json()) as {
      packets: EncryptedSyncPacket[];
      hasMore: boolean;
      retentionGap: boolean;
    };
    expect(pullBJson.packets).toHaveLength(1);
    expect(pullBJson.hasMore).toBe(false);
    expect(pullBJson.retentionGap).toBe(false);
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get()).toEqual({ c: 1 });

    // B ACKs -> B delivery removed, packet MUST remain for C!
    const ackB = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/sync/ack',
      nowMs: baseNow + 23_000,
      body: { packetIds: [pkt.packetId] },
    });
    expect(ackB.status).toBe(200);
    expect(await ackB.json()).toEqual({ ackedCount: 1, deletedPacketsCount: 0 });
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get()).toEqual({ c: 1 });

    // C pulls and decrypts exact payload with Phase 2A decryptSyncPayload
    const pullC = await signedFetch({
      env,
      device: devC,
      method: 'GET',
      path: '/v1/sync/pull?limit=50',
      nowMs: baseNow + 24_000,
    });
    const pullCJson = (await pullC.json()) as { packets: EncryptedSyncPacket[] };
    expect(pullCJson.packets).toHaveLength(1);
    const decrypted = await decryptSyncPayload({
      packet: pullCJson.packets[0],
      syncKey: syncKeyC,
      expectedGroupId: groupId,
    });
    expect(decrypted).toEqual(payload);

    // C ACKs -> final recipient acknowledged, ciphertext deleted immediately!
    const ackC = await signedFetch({
      env,
      device: devC,
      method: 'POST',
      path: '/v1/sync/ack',
      nowMs: baseNow + 25_000,
      body: { packetIds: [pkt.packetId] },
    });
    expect(ackC.status).toBe(200);
    expect(await ackC.json()).toEqual({ ackedCount: 1, deletedPacketsCount: 1 });
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packets').get()).toEqual({ c: 0 });
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM packet_deliveries').get()).toEqual({
      c: 0,
    });

    // Double ACK is idempotent
    const ackC2 = await signedFetch({
      env,
      device: devC,
      method: 'POST',
      path: '/v1/sync/ack',
      nowMs: baseNow + 26_000,
      body: { packetIds: [pkt.packetId] },
    });
    expect(await ackC2.json()).toEqual({ ackedCount: 0, deletedPacketsCount: 0 });
  });

  it('blocks plaintext envelope fields, oversized packets (>256KB), huge batches, and 25MB quota overflow', async () => {
    const devA = await makeDevice('a');
    const devB = await makeDevice('b');
    const groupId = 'grp-limits-01';
    const syncKey = await generateSyncGroupKey();

    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey,
      keyEpoch: 1,
      nowMs: baseNow,
    });

    const validPkt = await encryptSyncPayload({
      payload: makePayload(devA.deviceId, 1),
      syncKey,
      groupId,
      keyEpoch: 1,
    });

    // Extra plaintext/binary field rejected
    const withExtra = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_000,
      body: { packets: [{ ...validPkt, buffer: 'fake-epub-bytes' }] },
    });
    expect(withExtra.status).toBe(400);

    // Sender spoofing rejected
    const spoofed = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_100,
      body: { packets: [{ ...validPkt, senderDeviceId: devB.deviceId }] },
    });
    expect(spoofed.status).toBe(403);

    // Tampered AAD rejected
    const badAad = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_200,
      body: { packets: [{ ...validPkt, aad: '{"tampered":true}' }] },
    });
    expect(badAad.status).toBe(400);

    // Single ciphertext > 256 KB rejected with 413
    const oversizedCt = bytesToBase64(new Uint8Array(MAX_PACKET_CIPHERTEXT_BYTES + 1));
    const oversizedRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_300,
      body: { packets: [{ ...validPkt, ciphertext: oversizedCt }] },
    });
    expect(oversizedRes.status).toBe(413);

    // Batch > 50 packets rejected with 413
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ ...validPkt, packetId: `p-${i}` }));
    const bigBatch = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_400,
      body: { packets: fiftyOne },
    });
    expect(bigBatch.status).toBe(413);

    // Streamed HTTP body > 1 MB without Content-Length header rejected with 413
    const hugeBody = JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 100) });
    const hugeRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_500,
      rawBodyOverride: hugeBody,
    });
    expect(hugeRes.status).toBe(413);

    // Per-group 25 MB pending mailbox quota -> 507
    harness.raw
      .prepare(
        `INSERT INTO packets (
          group_id, packet_id, sender_device_id, device_seq, key_epoch,
          iv, ciphertext, aad, byte_size, created_at, expires_at
        ) VALUES (?, 'pkt-quota-fill', ?, 1, 1, 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAA==', '{}', ?, ?, ?)`
      )
      .run(
        groupId,
        devA.deviceId,
        MAX_GROUP_MAILBOX_BYTES - 10,
        baseNow,
        baseNow + PACKET_RETENTION_TTL_MS
      );

    const quotaRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_600,
      body: { packets: [validPkt] },
    });
    expect(quotaRes.status).toBe(507);
  });

  it('revokes compromised devices, drops their deliveries, and coordinates key-epoch rotation', async () => {
    const devA = await makeDevice('a');
    const devB = await makeDevice('b'); // to be revoked
    const devC = await makeDevice('c'); // stays trusted
    const groupId = 'grp-revoke-01';
    const syncKeyV1 = await generateSyncGroupKey();

    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey: syncKeyV1,
      keyEpoch: 1,
      nowMs: baseNow,
    });
    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devC,
      groupId,
      syncKey: syncKeyV1,
      keyEpoch: 1,
      nowMs: baseNow + 10_000,
    });

    // Push an epoch-1 packet queued for both B and C
    const preRevokePkt = await encryptSyncPayload({
      payload: makePayload(devA.deviceId, 1),
      syncKey: syncKeyV1,
      groupId,
      keyEpoch: 1,
    });
    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 20_000,
      body: { packets: [preRevokePkt] },
    });

    // Device A revokes Device B
    const revokeRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/devices/${devB.deviceId}/revoke`,
      nowMs: baseNow + 21_000,
    });
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toMatchObject({
      revoked: true,
      alreadyRevoked: false,
      targetDeviceId: devB.deviceId,
    });

    // Revoked device B is blocked immediately (403) and its deliveries are gone
    const bPull = await signedFetch({
      env,
      device: devB,
      method: 'GET',
      path: '/v1/sync/pull',
      nowMs: baseNow + 22_000,
    });
    expect(bPull.status).toBe(403);
    expect(((await bPull.json()) as { error: string }).error).toBe('device_revoked');
    expect(
      harness.raw
        .prepare('SELECT COUNT(*) AS c FROM packet_deliveries WHERE recipient_device_id = ?')
        .get(devB.deviceId)
    ).toEqual({ c: 0 });

    // Non-revoked Device C still has its pre-revoke delivery
    expect(
      harness.raw
        .prepare('SELECT COUNT(*) AS c FROM packet_deliveries WHERE recipient_device_id = ?')
        .get(devC.deviceId)
    ).toEqual({ c: 1 });

    // Push key_rotation packet wrapped pairwise for C's ECDH key under epoch 1
    const syncKeyV2 = await generateSyncGroupKey();
    const wrappedV2ForC = await wrapSyncKeyForEpochRotation({
      newSyncKey: syncKeyV2,
      peerIdentityEcdhPubJwk: devC.keys.ecdhPublicJwk,
      fromDeviceId: devA.deviceId,
      toDeviceId: devC.deviceId,
      newKeyEpoch: 2,
    });
    const rotPkt = await encryptSyncPayload({
      payload: {
        opId: `op-rot-${crypto.randomUUID()}`,
        senderDeviceId: devA.deviceId,
        deviceSeq: 2,
        hlc: '1766500023000-00001-a',
        entityType: 'key_rotation',
        entityId: 'epoch-2',
        action: 'upsert',
        data: { bundles: { [devC.deviceId]: wrappedV2ForC } },
      },
      syncKey: syncKeyV1,
      groupId,
      keyEpoch: 1,
    });
    expect(
      (
        await signedFetch({
          env,
          device: devA,
          method: 'POST',
          path: '/v1/sync/push',
          nowMs: baseNow + 23_000,
          body: { packets: [rotPkt] },
        })
      ).status
    ).toBe(200);

    // Non-monotonic epoch jump rejected
    const badEpoch = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 24_000,
      body: { newKeyEpoch: 5 },
    });
    expect(badEpoch.status).toBe(409);

    // Advance epoch 1 -> 2
    const okEpoch = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 24_100,
      body: { newKeyEpoch: 2 },
    });
    expect(okEpoch.status).toBe(200);
    expect(await okEpoch.json()).toEqual({ groupId, currentKeyEpoch: 2, idempotentReplay: false });

    // Stale epoch 1 push & future epoch 3 push rejected per-packet
    const stalePkt = await encryptSyncPayload({
      payload: makePayload(devA.deviceId, 3),
      syncKey: syncKeyV1,
      groupId,
      keyEpoch: 1,
    });
    const futurePkt = await encryptSyncPayload({
      payload: makePayload(devA.deviceId, 4),
      syncKey: syncKeyV2,
      groupId,
      keyEpoch: 3,
    });
    const mixedEpochRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 24_200,
      body: { packets: [stalePkt, futurePkt] },
    });
    expect(await mixedEpochRes.json()).toMatchObject({
      acceptedOpIds: [],
      rejectedOpIds: [
        { opId: stalePkt.packetId, reason: 'stale_key_epoch' },
        { opId: futurePkt.packetId, reason: 'future_key_epoch' },
      ],
    });

    // Epoch 2 packet succeeds; C unwraps syncKeyV2 and decrypts it cleanly!
    const v2Payload = makePayload(devA.deviceId, 5, 'Post-rotation secret passage');
    const v2Pkt = await encryptSyncPayload({
      payload: v2Payload,
      syncKey: syncKeyV2,
      groupId,
      keyEpoch: 2,
    });
    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 24_300,
      body: { packets: [v2Pkt] },
    });

    const cPull = (await (
      await signedFetch({
        env,
        device: devC,
        method: 'GET',
        path: '/v1/sync/pull',
        nowMs: baseNow + 25_000,
      })
    ).json()) as { packets: EncryptedSyncPacket[]; currentKeyEpoch: number };
    expect(cPull.currentKeyEpoch).toBe(2);
    const pulledRot = cPull.packets.find((p) => p.packetId === rotPkt.packetId)!;
    const rotDecrypted = await decryptSyncPayload({
      packet: pulledRot,
      syncKey: syncKeyV1,
      expectedGroupId: groupId,
    });
    const bundles = rotDecrypted.data!.bundles as Record<string, WrappedKeyBundle>;
    const unwrappedV2 = await unwrapSyncKeyForEpochRotation({
      bundle: bundles[devC.deviceId],
      myIdentityEcdhPrivateKey: devC.keys.ecdhPrivateKey,
      expectedFromDeviceId: devA.deviceId,
      myDeviceId: devC.deviceId,
      expectedNewKeyEpoch: 2,
    });
    const pulledV2 = cPull.packets.find((p) => p.packetId === v2Pkt.packetId)!;
    expect(
      await decryptSyncPayload({
        packet: pulledV2,
        syncKey: unwrappedV2,
        expectedGroupId: groupId,
      })
    ).toEqual(v2Payload);
  });

  it('prunes expired pairings, nonces, rate limits, and packets while flagging retentionGap', async () => {
    const devA = await makeDevice('a');
    const devB = await makeDevice('b');
    const groupId = 'grp-cleanup-01';
    const syncKey = await generateSyncGroupKey();

    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey,
      keyEpoch: 1,
      nowMs: baseNow,
    });

    // Leave an active pairing + packet un-ACKed for offline Device B
    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 10_000,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        commitA: 'd'.repeat(64),
      },
    });
    const pkt = await encryptSyncPayload({
      payload: makePayload(devA.deviceId, 1),
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 11_000,
      body: { packets: [pkt] },
    });

    // Advance past 30-day retention window and execute hourly cleanup cron
    const later = baseNow + PACKET_RETENTION_TTL_MS + 60_000;
    const summary = await runCleanup(env, later);
    expect(summary.expiredPairingsDeleted).toBe(1);
    expect(summary.expiredNoncesDeleted).toBeGreaterThan(0);
    expect(summary.expiredRateLimitsDeleted).toBeGreaterThan(0);
    expect(summary.devicesFlaggedRetentionGap).toBe(1);
    expect(summary.expiredPacketsDeleted).toBe(1);

    // Offline Device B returns and learns retentionGap = true
    const pullAfterGap = (await (
      await signedFetch({
        env,
        device: devB,
        method: 'GET',
        path: '/v1/sync/pull',
        nowMs: later + 1000,
      })
    ).json()) as { packets: EncryptedSyncPacket[]; retentionGap: boolean };
    expect(pullAfterGap.packets).toHaveLength(0);
    expect(pullAfterGap.retentionGap).toBe(true);

    // Clearing retentionGap after snapshot recovery resets flag cleanly
    const clearRes = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/sync/ack',
      nowMs: later + 2000,
      body: { packetIds: [], clearRetentionGap: true },
    });
    expect(clearRes.status).toBe(200);
    const pullCleared = (await (
      await signedFetch({
        env,
        device: devB,
        method: 'GET',
        path: '/v1/sync/pull',
        nowMs: later + 3000,
      })
    ).json()) as { retentionGap: boolean };
    expect(pullCleared.retentionGap).toBe(false);
  });

  it('enforces cross-group isolation, bad-signature pairing lockout, active slot caps, and malformed Content-Length rejection', async () => {
    const devA1 = await makeDevice('g1a');
    const devB1 = await makeDevice('g1b');
    const devA2 = await makeDevice('g2a');
    const group1 = 'grp-iso-01';
    const group2 = 'grp-iso-02';
    const key1 = await generateSyncGroupKey();
    const key2 = await generateSyncGroupKey();

    await pairTwoDevices({
      env,
      initiator: devA1,
      joiner: devB1,
      groupId: group1,
      syncKey: key1,
      keyEpoch: 1,
      nowMs: baseNow,
    });

    // Bootstrap second independent group
    const g2Code = generatePairingCode();
    const g2Lookup = await computePairingLookupId(g2Code);
    const g2CommitA = 'e'.repeat(64);
    const g2Init = await signedFetch({
      env,
      device: devA2,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 1000,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: g2Lookup,
        groupId: group2,
        commitA: g2CommitA,
        pubSignA: devA2.keys.signPublicJwk,
      },
    });
    expect(g2Init.status).toBe(201);
    const { pairingId: g2PairingId } = (await g2Init.json()) as { pairingId: string };

    // Cross-group attacks from group 1 device against group 2 resources
    expect(
      (
        await signedFetch({
          env,
          device: devA1,
          method: 'GET',
          path: `/v1/pair/${g2PairingId}/status`,
          nowMs: baseNow + 2000,
        })
      ).status
    ).toBe(404);

    expect(
      (
        await signedFetch({
          env,
          device: devA1,
          method: 'POST',
          path: `/v1/devices/${devA2.deviceId}/revoke`,
          nowMs: baseNow + 2100,
        })
      ).status
    ).toBe(404);

    const crossGroupPkt = await encryptSyncPayload({
      payload: makePayload(devA1.deviceId, 1),
      syncKey: key2,
      groupId: group2,
      keyEpoch: 1,
    });
    expect(
      (
        await signedFetch({
          env,
          device: devA1,
          method: 'POST',
          path: '/v1/sync/push',
          nowMs: baseNow + 2200,
          body: { packets: [crossGroupPkt] },
        })
      ).status
    ).toBe(403);

    // Invalid signature on a known lookupId burns attempts and locks pairing slot at 5
    const attacker = await makeDevice('att');
    const attCommitB = 'f'.repeat(64);
    for (let i = 0; i < 5; i++) {
      const bodyStr = JSON.stringify({
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: g2Lookup,
        commitB: attCommitB,
        pubSignB: attacker.keys.signPublicJwk,
      });
      const nonce = `badsig-${i}-${crypto.randomUUID()}`;
      const wrongSig = await signSyncRequest({
        privateKey: devA1.keys.signPrivateKey, // wrong private key!
        method: 'POST',
        path: '/v1/pair/claim',
        bodyText: bodyStr,
        timestampMs: baseNow + 3000 + i,
        nonce,
      });
      const res = await handleRelayRequest(
        new Request(`${BASE_URL}/v1/pair/claim`, {
          method: 'POST',
          headers: {
            Origin: ORIGIN,
            'Content-Type': 'application/json',
            'CF-Connecting-IP': `198.51.100.${i + 1}`,
            'X-Sync-Device-Id': attacker.deviceId,
            'X-Sync-Timestamp': String(baseNow + 3000 + i),
            'X-Sync-Nonce': nonce,
            'X-Sync-Signature': wrongSig,
          },
          body: bodyStr,
        }),
        env,
        baseNow + 3000 + i
      );
      expect(res.status).toBe(401);
    }

    const lockedRes = await signedFetch({
      env,
      device: attacker,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 4000,
      ip: '198.51.100.200',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: g2Lookup,
        commitB: attCommitB,
        pubSignB: attacker.keys.signPublicJwk,
      },
    });
    expect(lockedRes.status).toBe(429);
    expect(((await lockedRes.json()) as { error: string }).error).toBe('pairing_locked');

    // Active pairing slot cap (5 max per group)
    for (let i = 0; i < 4; i++) {
      const r = await signedFetch({
        env,
        device: devA2,
        method: 'POST',
        path: '/v1/pair/init',
        nowMs: baseNow + 5000 + i,
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          lookupId: await computePairingLookupId(generatePairingCode()),
          groupId: group2,
          commitA: g2CommitA,
        },
      });
      expect(r.status).toBe(201);
    }
    const sixth = await signedFetch({
      env,
      device: devA2,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 5010,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId: group2,
        commitA: g2CommitA,
      },
    });
    expect(sixth.status).toBe(429);

    // Revoking a device cancels its active pairings
    const revokeA2 = await signedFetch({
      env,
      device: devA2,
      method: 'POST',
      path: `/v1/devices/${devA2.deviceId}/revoke`,
      nowMs: baseNow + 6000,
    });
    expect(revokeA2.status).toBe(200);
    expect(harness.raw.prepare('SELECT COUNT(*) AS c FROM pairings WHERE group_id = ?').get(group2)).toEqual({ c: 0 });

    // Malformed Content-Length rejected cleanly with 400
    const badLenRes = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/init`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          'Content-Length': 'abc',
        },
        body: '{}',
      }),
      env,
      baseNow + 7000
    );
    expect(badLenRes.status).toBe(400);
  });

  it('enforces H2 pairing v2 downgrade rejection, HMAC lookup separation, commit-before-reveal ordering, reveal replay, and wrapped bundle binding', async () => {
    const devA = await makeDevice('h2a');
    const devB = await makeDevice('h2b');
    const groupId = 'grp-h2-sec-01';
    const ephA = await generateEphemeralEcdhKeyPair();
    const ephB = await generateEphemeralEcdhKeyPair();
    const ephEvil = await generateEphemeralEcdhKeyPair();
    const nonceA = generatePairingNonce();
    const nonceB = generatePairingNonce();
    const code = generatePairingCode();
    const lookupId = await computePairingLookupId(code);
    const commitA = await computePairingCommitA({
      groupId,
      initiatorDeviceId: devA.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      ePubA: ephA.publicJwk,
      nonceA,
    });
    const commitB = await computePairingCommitB({
      claimerDeviceId: devB.deviceId,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubB: devB.keys.ecdhPublicJwk,
      ePubB: ephB.publicJwk,
      nonceB,
    });

    // 1. Reject legacy v1 init payload (no silent downgrade)
    const v1Init = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        lookupId,
        groupId,
        ePubA: ephA.publicJwk,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(v1Init.status).toBe(400);
    expect(((await v1Init.json()) as { error: string }).error).toBe('unsupported_pairing_version');

    // 2. Reject invalid lookupId format
    const badLookup = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 10,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: 'not-a-sha256',
        groupId,
        commitA,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(badLookup.status).toBe(400);

    // 3. Dedicated PAIRING_LOOKUP_SECRET derives keyed storage lookup_id; distinct secrets isolate slots
    const altEnv: Env = { ...env, PAIRING_LOOKUP_SECRET: 'fedcba9876543210'.repeat(4) };
    const initDefault = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 20,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId,
        groupId,
        commitA,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(initDefault.status).toBe(201);
    const { pairingId } = (await initDefault.json()) as { pairingId: string };
    const defaultRow = harness.raw
      .prepare('SELECT lookup_id FROM pairings WHERE pairing_id = ?')
      .get(pairingId) as { lookup_id: string };
    expect(defaultRow.lookup_id).not.toBe(lookupId);

    const lookupAlt = await computePairingLookupId(generatePairingCode());
    const initAlt = await signedFetch({
      env: altEnv,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 30,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookupAlt,
        groupId,
        commitA,
      },
    });
    expect(initAlt.status).toBe(201);
    const { pairingId: pAlt } = (await initAlt.json()) as { pairingId: string };
    // Claiming pAlt with a different PAIRING_LOOKUP_SECRET cannot find it (distinct HMAC key)
    const crossSecretClaim = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 40,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookupAlt,
        commitB,
        pubSignB: devB.keys.signPublicJwk,
      },
    });
    expect(crossSecretClaim.status).toBe(404);
    await signedFetch({ env, device: devA, method: 'POST', path: `/v1/pair/${pAlt}/cancel`, nowMs: baseNow + 50 });

    // 4. Reject v1 claim payload
    const v1Claim = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 60,
      body: {
        lookupId,
        ePubB: ephB.publicJwk,
        pubSignB: devB.keys.signPublicJwk,
      },
    });
    expect(v1Claim.status).toBe(400);
    expect(((await v1Claim.json()) as { error: string }).error).toBe('unsupported_pairing_version');

    // Valid v2 claim locks commitB
    expect(
      (
        await signedFetch({
          env,
          device: devB,
          method: 'POST',
          path: '/v1/pair/claim',
          nowMs: baseNow + 100,
          body: {
            v: PAIRING_PROTOCOL_VERSION,
            lookupId,
            commitB,
            pubSignB: devB.keys.signPublicJwk,
          },
        })
      ).status
    ).toBe(200);

    // 5. Out-of-order claimer reveal BEFORE revealA -> 409 pairing_not_ready
    const earlyClaimerReveal = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 150,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'claimer',
        ePubB: ephB.publicJwk,
        nonceB,
        sigB: bytesToBase64(new Uint8Array(64)),
      },
    });
    expect(earlyClaimerReveal.status).toBe(409);

    // 6. Commitment substitution in revealA (wrong ePubA) -> 400 commitment_mismatch
    const sigABad = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: canonicalizePairingRevealAMessage({
        pairingId,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devB.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devB.keys.signPublicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        commitA,
        commitB,
        ePubA: ephEvil.publicJwk,
        nonceA,
      }),
    });
    const subA = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 170,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'initiator',
        ePubA: ephEvil.publicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        nonceA,
        sigA: sigABad,
      },
    });
    expect(subA.status).toBe(400);
    expect(((await subA.json()) as { error: string }).error).toBe('commitment_mismatch');

    // 6b. Commitment substitution in revealA (wrong long-term idEcdhPubA) -> 400 commitment_mismatch
    const subIdEcdhA = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 172,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'initiator',
        ePubA: ephA.publicJwk,
        idEcdhPubA: ephEvil.publicJwk,
        nonceA,
        sigA: sigABad,
      },
    });
    expect(subIdEcdhA.status).toBe(400);
    expect(((await subIdEcdhA.json()) as { error: string }).error).toBe('commitment_mismatch');

    // 7. Invalid nonceA format -> 400
    const badNonceA = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 175,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'initiator',
        ePubA: ephA.publicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        nonceA: 'short-nonce',
        sigA: sigABad,
      },
    });
    expect(badNonceA.status).toBe(400);

    // 8. Private key scalar `d` on revealA ePubA -> 400
    const dInEpub = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 180,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'initiator',
        ePubA: { ...ephA.publicJwk, d: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        nonceA,
        sigA: sigABad,
      },
    });
    expect(dInEpub.status).toBe(400);

    // 9. Bad sigA -> 401 invalid_signature
    const validRevealAMsg = canonicalizePairingRevealAMessage({
      pairingId,
      groupId,
      initiatorDeviceId: devA.deviceId,
      claimerDeviceId: devB.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      commitA,
      commitB,
      ePubA: ephA.publicJwk,
      nonceA,
    });
    const wrongKeySigA = await signCanonicalMessage({
      privateKey: devB.keys.signPrivateKey,
      message: validRevealAMsg,
    });
    const badSigARes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 190,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'initiator',
        ePubA: ephA.publicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        nonceA,
        sigA: wrongKeySigA,
      },
    });
    expect(badSigARes.status).toBe(401);
    expect(((await badSigARes.json()) as { error: string }).error).toBe('invalid_signature');

    // Valid revealA
    const goodSigA = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: validRevealAMsg,
    });
    expect(
      (
        await signedFetch({
          env,
          device: devA,
          method: 'POST',
          path: `/v1/pair/${pairingId}/reveal`,
          nowMs: baseNow + 200,
          body: { v: PAIRING_PROTOCOL_VERSION, role: 'initiator', ePubA: ephA.publicJwk, idEcdhPubA: devA.keys.ecdhPublicJwk, nonceA, sigA: goodSigA },
        })
      ).status
    ).toBe(200);

    // 10. Reveal replay for initiator -> 409 reveal_already_submitted
    const replayRevealA = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 210,
      body: { v: PAIRING_PROTOCOL_VERSION, role: 'initiator', ePubA: ephA.publicJwk, idEcdhPubA: devA.keys.ecdhPublicJwk, nonceA, sigA: goodSigA },
    });
    expect(replayRevealA.status).toBe(409);
    expect(((await replayRevealA.json()) as { error: string }).error).toBe('reveal_already_submitted');

    // 11. Approve BEFORE revealB -> 409 pairing_not_ready
    const syncKey = await generateSyncGroupKey();
    const transcript: PairingTranscriptFields = {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId,
      groupId,
      initiatorDeviceId: devA.deviceId,
      claimerDeviceId: devB.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      idEcdhPubB: devB.keys.ecdhPublicJwk,
      commitA,
      commitB,
      ePubA: ephA.publicJwk,
      ePubB: ephB.publicJwk,
      nonceA,
      nonceB,
    };
    const transcriptHash = await computePairingTranscriptHash(transcript);
    const wrapKeyA = await derivePairingWrapKey({
      ephemeralPrivateKey: ephA.privateKey,
      peerEphemeralPubJwk: ephB.publicJwk,
      rawCode: code,
      lookupId,
      transcriptHash,
    });
    const validBundle = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: wrapKeyA,
      purpose: 'pair_wrap',
      contextId: pairingId,
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash,
    });
    const rosterSig = await signSyncRequest({
      privateKey: devA.keys.signPrivateKey,
      method: 'POST',
      path: `/roster/${groupId}`,
      bodyText: '',
      timestampMs: baseNow + 220,
      nonce: `r-${crypto.randomUUID()}`,
    });
    const earlyApprove = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId}/approve`,
      nowMs: baseNow + 220,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        claimerDeviceId: devB.deviceId,
        claimerPubSignJwk: devB.keys.signPublicJwk,
        wrappedBundle: validBundle,
        rosterSig,
      },
    });
    expect(earlyApprove.status).toBe(409);

    // 12. Commitment substitution on revealB -> 400 commitment_mismatch
    const badRevealB = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 230,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'claimer',
        ePubB: ephEvil.publicJwk,
        idEcdhPubB: devB.keys.ecdhPublicJwk,
        nonceB,
        sigB: bytesToBase64(new Uint8Array(64)),
      },
    });
    expect(badRevealB.status).toBe(400);
    expect(((await badRevealB.json()) as { error: string }).error).toBe('commitment_mismatch');

    // 13. Bad sigB on revealB -> 401 invalid_signature
    const wrongSigB = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: canonicalizePairingTranscript(transcript),
    });
    const badSigBRes = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: `/v1/pair/${pairingId}/reveal`,
      nowMs: baseNow + 240,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'claimer',
        ePubB: ephB.publicJwk,
        idEcdhPubB: devB.keys.ecdhPublicJwk,
        nonceB,
        sigB: wrongSigB,
      },
    });
    expect(badSigBRes.status).toBe(401);

    // Valid revealB
    const goodSigB = await signCanonicalMessage({
      privateKey: devB.keys.signPrivateKey,
      message: canonicalizePairingTranscript(transcript),
    });
    expect(
      (
        await signedFetch({
          env,
          device: devB,
          method: 'POST',
          path: `/v1/pair/${pairingId}/reveal`,
          nowMs: baseNow + 250,
          body: { v: PAIRING_PROTOCOL_VERSION, role: 'claimer', ePubB: ephB.publicJwk, idEcdhPubB: devB.keys.ecdhPublicJwk, nonceB, sigB: goodSigB },
        })
      ).status
    ).toBe(200);

    // Replay revealB -> 409
    expect(
      (
        await signedFetch({
          env,
          device: devB,
          method: 'POST',
          path: `/v1/pair/${pairingId}/reveal`,
          nowMs: baseNow + 260,
          body: { v: PAIRING_PROTOCOL_VERSION, role: 'claimer', ePubB: ephB.publicJwk, idEcdhPubB: devB.keys.ecdhPublicJwk, nonceB, sigB: goodSigB },
        })
      ).status
    ).toBe(409);

    // 14. Wrapped bundle bound to wrong transcriptHash / contextId / v1 rejected by relay
    const wrongHashBundle = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: wrapKeyA,
      purpose: 'pair_wrap',
      contextId: pairingId,
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash: '0'.repeat(64),
    });
    const wrongCtxBundle = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: wrapKeyA,
      purpose: 'pair_wrap',
      contextId: 'pair-other',
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash,
    });
    const v1Bundle = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: wrapKeyA,
      purpose: 'pair_wrap',
      contextId: pairingId,
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      version: 1,
    });
    for (const badBundle of [wrongHashBundle, wrongCtxBundle, v1Bundle]) {
      const r = await signedFetch({
        env,
        device: devA,
        method: 'POST',
        path: `/v1/pair/${pairingId}/approve`,
        nowMs: baseNow + 270,
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          claimerDeviceId: devB.deviceId,
          claimerPubSignJwk: devB.keys.signPublicJwk,
          wrappedBundle: badBundle,
          rosterSig,
        },
      });
      expect(r.status).toBe(400);
    }

    // Valid approve succeeds
    expect(
      (
        await signedFetch({
          env,
          device: devA,
          method: 'POST',
          path: `/v1/pair/${pairingId}/approve`,
          nowMs: baseNow + 280,
          body: {
            v: PAIRING_PROTOCOL_VERSION,
            claimerDeviceId: devB.deviceId,
            claimerPubSignJwk: devB.keys.signPublicJwk,
            wrappedBundle: validBundle,
            rosterSig,
          },
        })
      ).status
    ).toBe(200);
  });

  it('M3: enforces strict slot-binding, field validation, allowlist, and no partial storage in validateWrappedBundleJson', async () => {
    const devA = await makeDevice('m3a');
    const devB = await makeDevice('m3b');
    const devC = await makeDevice('m3c');
    const pairingId = 'pair-m3-slot-0001';
    const otherPairingId = 'pair-m3-other-0002';
    const transcriptHash = '1'.repeat(64);
    const syncKey = await generateSyncGroupKey();
    const wrapKey = await generateSyncGroupKey();

    const validBundle = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey,
      purpose: 'pair_wrap',
      contextId: pairingId,
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash,
    });
    const expected = {
      pairingId,
      contextId: pairingId,
      fromDeviceId: devA.deviceId,
      toDeviceId: devB.deviceId,
      keyEpoch: 1,
      transcriptHash,
    };

    // Valid bundle accepted
    expect(() => validateWrappedBundleJson(validBundle, expected)).not.toThrow();

    // Missing expected context or invalid expected bindings rejected
    expect(() =>
      validateWrappedBundleJson(
        validBundle,
        undefined as unknown as Parameters<typeof validateWrappedBundleJson>[1]
      )
    ).toThrow();
    expect(() =>
      validateWrappedBundleJson(validBundle, { ...expected, contextId: otherPairingId })
    ).toThrow();
    expect(() =>
      validateWrappedBundleJson(validBundle, { ...expected, toDeviceId: devA.deviceId })
    ).toThrow();
    expect(() =>
      validateWrappedBundleJson(validBundle, { ...expected, pairingId: 'short' })
    ).toThrow();

    // Unexpected extra properties rejected (strict allowlist)
    for (const extra of [
      { extra: 'unexpected' },
      { pairingId },
      { ephemeralPubJwk: devA.keys.ecdhPublicJwk },
    ]) {
      expect(() =>
        validateWrappedBundleJson({ ...validBundle, ...extra }, expected)
      ).toThrow();
    }

    // Independently test every required field for missing or malformed values
    const requiredFields = [
      'v',
      'purpose',
      'contextId',
      'fromDeviceId',
      'toDeviceId',
      'keyEpoch',
      'iv',
      'ciphertext',
      'aad',
    ] as const;
    for (const field of requiredFields) {
      const missing = { ...(validBundle as unknown as Record<string, unknown>) };
      delete missing[field];
      expect(() => validateWrappedBundleJson(missing, expected), `missing ${field}`).toThrow();
      expect(
        () =>
          validateWrappedBundleJson(
            { ...(validBundle as unknown as Record<string, unknown>), [field]: field === 'keyEpoch' ? 'bad' : 123 },
            expected
          ),
        `malformed ${field}`
      ).toThrow();
    }

    // Specific malformed values for iv/ciphertext/keyEpoch/ids
    expect(() => validateWrappedBundleJson({ ...validBundle, keyEpoch: 0 }, expected)).toThrow();
    expect(() => validateWrappedBundleJson({ ...validBundle, keyEpoch: 1.5 }, expected)).toThrow();
    expect(() => validateWrappedBundleJson({ ...validBundle, contextId: 'bad!' }, expected)).toThrow();
    expect(() => validateWrappedBundleJson({ ...validBundle, iv: bytesToBase64(new Uint8Array(8)) }, expected)).toThrow();
    expect(() => validateWrappedBundleJson({ ...validBundle, ciphertext: bytesToBase64(new Uint8Array(8)) }, expected)).toThrow();

    // Slot mismatches: wrong context/pairing, sender, recipient, keyEpoch, transcriptHash
    expect(() => validateWrappedBundleJson(validBundle, { ...expected, pairingId: otherPairingId, contextId: otherPairingId })).toThrow();
    expect(() => validateWrappedBundleJson(validBundle, { ...expected, fromDeviceId: devC.deviceId })).toThrow();
    expect(() => validateWrappedBundleJson(validBundle, { ...expected, toDeviceId: devC.deviceId })).toThrow();
    expect(() => validateWrappedBundleJson(validBundle, { ...expected, keyEpoch: 2 })).toThrow();
    expect(() => validateWrappedBundleJson(validBundle, { ...expected, transcriptHash: '2'.repeat(64) })).toThrow();

    // End-to-end replay: bundle from pair 1 reused on pair 2 fails with 400 and leaves zero partial DB state
    const groupId = 'grp-m3-e2e-01';
    const pair1 = await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey,
      keyEpoch: 1,
      nowMs: baseNow,
    });
    expect(pair1.pairingId).toBeTruthy();

    const code2 = generatePairingCode();
    const lookup2 = await computePairingLookupId(code2);
    const ephA2 = await generateEphemeralEcdhKeyPair();
    const ephC2 = await generateEphemeralEcdhKeyPair();
    const nonceA2 = generatePairingNonce();
    const nonceC2 = generatePairingNonce();
    const commitA2 = await computePairingCommitA({
      groupId,
      initiatorDeviceId: devA.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      ePubA: ephA2.publicJwk,
      nonceA: nonceA2,
    });
    const commitC2 = await computePairingCommitB({
      claimerDeviceId: devC.deviceId,
      pubSignB: devC.keys.signPublicJwk,
      idEcdhPubB: devC.keys.ecdhPublicJwk,
      ePubB: ephC2.publicJwk,
      nonceB: nonceC2,
    });
    const init2Res = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 10_000,
      body: { v: PAIRING_PROTOCOL_VERSION, lookupId: lookup2, groupId, commitA: commitA2 },
    });
    const { pairingId: pairingId2 } = (await init2Res.json()) as { pairingId: string };
    await signedFetch({
      env,
      device: devC,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 10_500,
      body: { v: PAIRING_PROTOCOL_VERSION, lookupId: lookup2, commitB: commitC2, pubSignB: devC.keys.signPublicJwk },
    });
    const sigA2 = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: canonicalizePairingRevealAMessage({
        pairingId: pairingId2,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devC.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devC.keys.signPublicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        commitA: commitA2,
        commitB: commitC2,
        ePubA: ephA2.publicJwk,
        nonceA: nonceA2,
      }),
    });
    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId2}/reveal`,
      nowMs: baseNow + 11_000,
      body: { v: PAIRING_PROTOCOL_VERSION, role: 'initiator', ePubA: ephA2.publicJwk, idEcdhPubA: devA.keys.ecdhPublicJwk, nonceA: nonceA2, sigA: sigA2 },
    });
    const sigC2 = await signCanonicalMessage({
      privateKey: devC.keys.signPrivateKey,
      message: canonicalizePairingTranscript({
        v: PAIRING_PROTOCOL_VERSION,
        pairingId: pairingId2,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devC.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devC.keys.signPublicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        idEcdhPubB: devC.keys.ecdhPublicJwk,
        commitA: commitA2,
        commitB: commitC2,
        ePubA: ephA2.publicJwk,
        ePubB: ephC2.publicJwk,
        nonceA: nonceA2,
        nonceB: nonceC2,
      }),
    });
    await signedFetch({
      env,
      device: devC,
      method: 'POST',
      path: `/v1/pair/${pairingId2}/reveal`,
      nowMs: baseNow + 11_500,
      body: { v: PAIRING_PROTOCOL_VERSION, role: 'claimer', ePubB: ephC2.publicJwk, idEcdhPubB: devC.keys.ecdhPublicJwk, nonceB: nonceC2, sigB: sigC2 },
    });

    const rosterSig2 = await signSyncRequest({
      privateKey: devA.keys.signPrivateKey,
      method: 'POST',
      path: `/roster/${groupId}`,
      bodyText: '',
      timestampMs: baseNow + 12_000,
      nonce: `r-m3-${crypto.randomUUID()}`,
    });
    const reusedApprove = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${pairingId2}/approve`,
      nowMs: baseNow + 12_000,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        claimerDeviceId: devC.deviceId,
        claimerPubSignJwk: devC.keys.signPublicJwk,
        wrappedBundle: validBundle, // copied from another pairing/device!
        rosterSig: rosterSig2,
      },
    });
    expect(reusedApprove.status).toBe(400);

    // Zero partial storage: pairing stays 'claimed', wrapped_bundle_json stays NULL, C not registered
    const p2Row = harness.raw
      .prepare('SELECT status, wrapped_bundle_json FROM pairings WHERE pairing_id = ?')
      .get(pairingId2) as { status: string; wrapped_bundle_json: string | null };
    expect(p2Row).toEqual({ status: 'claimed', wrapped_bundle_json: null });
    expect(
      harness.raw.prepare('SELECT device_id FROM devices WHERE device_id = ?').get(devC.deviceId)
    ).toBeUndefined();
  });

  it('M4: scopes duplicate detection by sender_device_id, handles concurrent collisions safely, and never ACKs rejected ops', async () => {
    const devA = await makeDevice('m4a');
    const devB = await makeDevice('m4b');
    const devC = await makeDevice('m4c');
    const groupId = 'grp-m4-dedup-01';
    const syncKey = await generateSyncGroupKey();

    await pairTwoDevices({ env, initiator: devA, joiner: devB, groupId, syncKey, keyEpoch: 1, nowMs: baseNow });
    await pairTwoDevices({ env, initiator: devA, joiner: devC, groupId, syncKey, keyEpoch: 1, nowMs: baseNow + 5000 });

    const sharedOpId = 'op-m4-shared-collision-01';
    const pktA = await encryptSyncPayload({
      payload: { ...makePayload(devA.deviceId, 1, 'From A'), opId: sharedOpId },
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const pktBCollide = await encryptSyncPayload({
      payload: { ...makePayload(devB.deviceId, 1, 'From B colliding'), opId: sharedOpId },
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const pktBValid = await encryptSyncPayload({
      payload: { ...makePayload(devB.deviceId, 2, 'From B valid'), opId: 'op-m4-b-unique-02' },
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const pktStaleEpoch = await encryptSyncPayload({
      payload: { ...makePayload(devB.deviceId, 3, 'Stale'), opId: 'op-m4-b-stale-03' },
      syncKey,
      groupId,
      keyEpoch: 1,
    });

    // 1. Device A pushes sharedOpId
    const pushA1 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_000,
      body: { packets: [pktA] },
    });
    expect(pushA1.status).toBe(200);
    expect(await pushA1.json()).toEqual({
      acceptedOpIds: [sharedOpId],
      rejectedOpIds: [],
      currentKeyEpoch: 1,
      deliveredTo: 2,
    });

    // 2. Same sender retry is idempotent (acceptedOpIds includes sharedOpId, deliveredTo: 0, no duplicate rows)
    const pushA2 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_100,
      body: { packets: [pktA] },
    });
    expect(await pushA2.json()).toEqual({
      acceptedOpIds: [sharedOpId],
      rejectedOpIds: [],
      currentKeyEpoch: 1,
      deliveredTo: 0,
    });
    expect(
      harness.raw.prepare('SELECT COUNT(*) AS c FROM packet_deliveries WHERE packet_id = ?').get(sharedOpId)
    ).toEqual({ c: 2 });

    // 3. Different sender (B) using same opId MUST be explicitly rejected (NEVER acknowledged!) alongside valid op
    const pushBMix = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_200,
      body: { packets: [pktBCollide, pktBValid] },
    });
    expect(pushBMix.status).toBe(200);
    expect(await pushBMix.json()).toEqual({
      acceptedOpIds: ['op-m4-b-unique-02'],
      rejectedOpIds: [{ opId: sharedOpId, reason: 'packet_id_conflict' }],
      currentKeyEpoch: 1,
      deliveredTo: 2,
    });
    // Original packet remains owned by A with exact original deliveries (B and C, never A!)
    const storedOwner = harness.raw
      .prepare('SELECT sender_device_id FROM packets WHERE group_id = ? AND packet_id = ?')
      .get(groupId, sharedOpId) as { sender_device_id: string };
    expect(storedOwner.sender_device_id).toBe(devA.deviceId);
    const deliveriesForShared = harness.raw
      .prepare('SELECT recipient_device_id FROM packet_deliveries WHERE group_id = ? AND packet_id = ? ORDER BY recipient_device_id')
      .all(groupId, sharedOpId) as Array<{ recipient_device_id: string }>;
    expect(deliveriesForShared.map((r) => r.recipient_device_id)).toEqual(
      [devB.deviceId, devC.deviceId].sort()
    );

    // 4. Concurrent same-sender duplicate submission is idempotent
    const sameConcurrentOpId = 'op-m4-concurrent-same-04';
    const pktASame = await encryptSyncPayload({
      payload: { ...makePayload(devA.deviceId, 4, 'Concurrent same'), opId: sameConcurrentOpId },
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const [sameRes1, sameRes2] = await Promise.all([
      signedFetch({ env, device: devA, method: 'POST', path: '/v1/sync/push', nowMs: baseNow + 10_300, body: { packets: [pktASame] } }),
      signedFetch({ env, device: devA, method: 'POST', path: '/v1/sync/push', nowMs: baseNow + 10_300, body: { packets: [pktASame] } }),
    ]);
    const sameJson1 = (await sameRes1.json()) as { acceptedOpIds: string[]; rejectedOpIds: unknown[] };
    const sameJson2 = (await sameRes2.json()) as { acceptedOpIds: string[]; rejectedOpIds: unknown[] };
    expect(sameJson1.acceptedOpIds).toEqual([sameConcurrentOpId]);
    expect(sameJson2.acceptedOpIds).toEqual([sameConcurrentOpId]);
    expect(sameJson1.rejectedOpIds).toEqual([]);
    expect(sameJson2.rejectedOpIds).toEqual([]);
    expect(
      harness.raw.prepare('SELECT COUNT(*) AS c FROM packets WHERE group_id = ? AND packet_id = ?').get(groupId, sameConcurrentOpId)
    ).toEqual({ c: 1 });

    // 5. Concurrent cross-sender collision: exactly ONE accepted, ONE rejected with packet_id_conflict
    const raceOpId = 'op-m4-concurrent-race-05';
    const raceA = await encryptSyncPayload({
      payload: { ...makePayload(devA.deviceId, 5, 'Race A'), opId: raceOpId },
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const raceB = await encryptSyncPayload({
      payload: { ...makePayload(devB.deviceId, 5, 'Race B'), opId: raceOpId },
      syncKey,
      groupId,
      keyEpoch: 1,
    });
    const [raceResA, raceResB] = await Promise.all([
      signedFetch({ env, device: devA, method: 'POST', path: '/v1/sync/push', nowMs: baseNow + 10_400, body: { packets: [raceA] } }),
      signedFetch({ env, device: devB, method: 'POST', path: '/v1/sync/push', nowMs: baseNow + 10_400, body: { packets: [raceB] } }),
    ]);
    const raceJsonA = (await raceResA.json()) as { acceptedOpIds: string[]; rejectedOpIds: Array<{ opId: string; reason: string }> };
    const raceJsonB = (await raceResB.json()) as { acceptedOpIds: string[]; rejectedOpIds: Array<{ opId: string; reason: string }> };
    const totalAccepted = raceJsonA.acceptedOpIds.length + raceJsonB.acceptedOpIds.length;
    const totalRejected = raceJsonA.rejectedOpIds.length + raceJsonB.rejectedOpIds.length;
    expect(totalAccepted).toBe(1);
    expect(totalRejected).toBe(1);
    expect([...raceJsonA.rejectedOpIds, ...raceJsonB.rejectedOpIds]).toEqual([
      { opId: raceOpId, reason: 'packet_id_conflict' },
    ]);
    const winnerRow = harness.raw
      .prepare('SELECT sender_device_id FROM packets WHERE group_id = ? AND packet_id = ?')
      .get(groupId, raceOpId) as { sender_device_id: string };
    const raceDeliveries = harness.raw
      .prepare('SELECT recipient_device_id FROM packet_deliveries WHERE group_id = ? AND packet_id = ?')
      .all(groupId, raceOpId) as Array<{ recipient_device_id: string }>;
    // Winning sender must never receive a delivery row for its own packet
    expect(raceDeliveries.map((r) => r.recipient_device_id)).not.toContain(winnerRow.sender_device_id);
    expect(raceDeliveries).toHaveLength(2);

    // 6. Rejected stale-epoch operation is never accepted/stored
    await signedFetch({ env, device: devA, method: 'POST', path: '/v1/sync/epoch', nowMs: baseNow + 10_500, body: { newKeyEpoch: 2 } });
    const staleRes = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 10_600,
      body: { packets: [pktStaleEpoch] },
    });
    expect(await staleRes.json()).toEqual({
      acceptedOpIds: [],
      rejectedOpIds: [{ opId: 'op-m4-b-stale-03', reason: 'stale_key_epoch' }],
      currentKeyEpoch: 2,
      deliveredTo: 0,
    });
    expect(
      harness.raw.prepare('SELECT packet_id FROM packets WHERE packet_id = ?').get('op-m4-b-stale-03')
    ).toBeUndefined();
  });

  it('M7: enforces MAX_DEVICES_PER_GROUP atomically under concurrency and bounds D1 push fanout without loss or false ACKs', async () => {
    const groupId = 'grp-m7-limit-01';
    const syncKey = await generateSyncGroupKey();
    const initiator = await makeDevice('m7-00');
    const devices: TestDevice[] = [initiator];

    // Pair up to MAX_DEVICES_PER_GROUP - 1 (15 total active devices)
    for (let i = 1; i < MAX_DEVICES_PER_GROUP - 1; i++) {
      const joiner = await makeDevice(`m7-${String(i).padStart(2, '0')}`);
      await pairTwoDevices({
        env,
        initiator,
        joiner,
        groupId,
        syncKey,
        keyEpoch: 1,
        nowMs: baseNow + i * 1000,
        ipInit: `203.0.113.${(i % 200) + 1}`,
        ipClaim: `198.51.100.${(i % 200) + 1}`,
      });
      devices.push(joiner);
    }
    expect(
      harness.raw.prepare('SELECT COUNT(*) AS c FROM devices WHERE group_id = ? AND revoked_at IS NULL').get(groupId)
    ).toEqual({ c: MAX_DEVICES_PER_GROUP - 1 });

    // Prepare two competing pairings (dev15 and dev16) past revealB while active count === 15
    const prepareClaimedAndRevealed = async (label: string, offsetMs: number, ipSeed: number) => {
      const joiner = await makeDevice(label);
      const code = generatePairingCode();
      const lookupId = await computePairingLookupId(code);
      const ephA = await generateEphemeralEcdhKeyPair();
      const ephB = await generateEphemeralEcdhKeyPair();
      const nonceA = generatePairingNonce();
      const nonceB = generatePairingNonce();
      const commitA = await computePairingCommitA({
        groupId,
        initiatorDeviceId: initiator.deviceId,
        pubSignA: initiator.keys.signPublicJwk,
        idEcdhPubA: initiator.keys.ecdhPublicJwk,
        ePubA: ephA.publicJwk,
        nonceA,
      });
      const commitB = await computePairingCommitB({
        claimerDeviceId: joiner.deviceId,
        pubSignB: joiner.keys.signPublicJwk,
        idEcdhPubB: joiner.keys.ecdhPublicJwk,
        ePubB: ephB.publicJwk,
        nonceB,
      });
      const initRes = await signedFetch({
        env,
        device: initiator,
        method: 'POST',
        path: '/v1/pair/init',
        nowMs: baseNow + offsetMs,
        body: { v: PAIRING_PROTOCOL_VERSION, lookupId, groupId, commitA },
      });
      expect(initRes.status).toBe(201);
      const { pairingId } = (await initRes.json()) as { pairingId: string };
      expect(
        (
          await signedFetch({
            env,
            device: joiner,
            method: 'POST',
            path: '/v1/pair/claim',
            nowMs: baseNow + offsetMs + 100,
            ip: `192.0.2.${ipSeed}`,
            body: { v: PAIRING_PROTOCOL_VERSION, lookupId, commitB, pubSignB: joiner.keys.signPublicJwk },
          })
        ).status
      ).toBe(200);
      const sigA = await signCanonicalMessage({
        privateKey: initiator.keys.signPrivateKey,
        message: canonicalizePairingRevealAMessage({
          pairingId,
          groupId,
          initiatorDeviceId: initiator.deviceId,
          claimerDeviceId: joiner.deviceId,
          pubSignA: initiator.keys.signPublicJwk,
          pubSignB: joiner.keys.signPublicJwk,
          idEcdhPubA: initiator.keys.ecdhPublicJwk,
          commitA,
          commitB,
          ePubA: ephA.publicJwk,
          nonceA,
        }),
      });
      expect(
        (
          await signedFetch({
            env,
            device: initiator,
            method: 'POST',
            path: `/v1/pair/${pairingId}/reveal`,
            nowMs: baseNow + offsetMs + 200,
            body: { v: PAIRING_PROTOCOL_VERSION, role: 'initiator', ePubA: ephA.publicJwk, idEcdhPubA: initiator.keys.ecdhPublicJwk, nonceA, sigA },
          })
        ).status
      ).toBe(200);
      const transcript: PairingTranscriptFields = {
        v: PAIRING_PROTOCOL_VERSION,
        pairingId,
        groupId,
        initiatorDeviceId: initiator.deviceId,
        claimerDeviceId: joiner.deviceId,
        pubSignA: initiator.keys.signPublicJwk,
        pubSignB: joiner.keys.signPublicJwk,
        idEcdhPubA: initiator.keys.ecdhPublicJwk,
        idEcdhPubB: joiner.keys.ecdhPublicJwk,
        commitA,
        commitB,
        ePubA: ephA.publicJwk,
        ePubB: ephB.publicJwk,
        nonceA,
        nonceB,
      };
      const transcriptHash = await computePairingTranscriptHash(transcript);
      const sigB = await signCanonicalMessage({
        privateKey: joiner.keys.signPrivateKey,
        message: canonicalizePairingTranscript(transcript),
      });
      expect(
        (
          await signedFetch({
            env,
            device: joiner,
            method: 'POST',
            path: `/v1/pair/${pairingId}/reveal`,
            nowMs: baseNow + offsetMs + 300,
            body: { v: PAIRING_PROTOCOL_VERSION, role: 'claimer', ePubB: ephB.publicJwk, idEcdhPubB: joiner.keys.ecdhPublicJwk, nonceB, sigB },
          })
        ).status
      ).toBe(200);
      const wrapKeyA = await derivePairingWrapKey({
        ephemeralPrivateKey: ephA.privateKey,
        peerEphemeralPubJwk: ephB.publicJwk,
        rawCode: code,
        lookupId,
        transcriptHash,
      });
      const wrappedBundle = await wrapSyncKeyWithKey({
        syncKey,
        wrapKey: wrapKeyA,
        purpose: 'pair_wrap',
        contextId: pairingId,
        fromDeviceId: initiator.deviceId,
        toDeviceId: joiner.deviceId,
        keyEpoch: 1,
        version: PAIRING_PROTOCOL_VERSION,
        transcriptHash,
      });
      const rosterSig = await signSyncRequest({
        privateKey: initiator.keys.signPrivateKey,
        method: 'POST',
        path: `/roster/${groupId}`,
        bodyText: '',
        timestampMs: baseNow + offsetMs + 400,
        nonce: `r-m7-${crypto.randomUUID()}`,
      });
      return { joiner, pairingId, wrappedBundle, rosterSig };
    };

    const cand1 = await prepareClaimedAndRevealed('m7-cand-16', 30_000, 16);
    const cand2 = await prepareClaimedAndRevealed('m7-cand-17', 31_000, 17);

    // Concurrent approvals: exactly ONE succeeds, the other gets 409 max_devices_reached!
    const [approveRes1, approveRes2] = await Promise.all([
      signedFetch({
        env,
        device: initiator,
        method: 'POST',
        path: `/v1/pair/${cand1.pairingId}/approve`,
        nowMs: baseNow + 32_000,
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          claimerDeviceId: cand1.joiner.deviceId,
          claimerPubSignJwk: cand1.joiner.keys.signPublicJwk,
          wrappedBundle: cand1.wrappedBundle,
          rosterSig: cand1.rosterSig,
        },
      }),
      signedFetch({
        env,
        device: initiator,
        method: 'POST',
        path: `/v1/pair/${cand2.pairingId}/approve`,
        nowMs: baseNow + 32_000,
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          claimerDeviceId: cand2.joiner.keys.signPublicJwk ? cand2.joiner.deviceId : '',
          claimerPubSignJwk: cand2.joiner.keys.signPublicJwk,
          wrappedBundle: cand2.wrappedBundle,
          rosterSig: cand2.rosterSig,
        },
      }),
    ]);
    const approveOutcomes = [
      { status: approveRes1.status, body: (await approveRes1.json()) as { error?: string } },
      { status: approveRes2.status, body: (await approveRes2.json()) as { error?: string } },
    ];
    expect(approveOutcomes.filter((o) => o.status === 200)).toHaveLength(1);
    const rejectedApprove = approveOutcomes.find((o) => o.status !== 200)!;
    expect(rejectedApprove.status).toBe(409);
    expect(rejectedApprove.body.error).toBe('max_devices_reached');
    expect(
      harness.raw.prepare('SELECT COUNT(*) AS c FROM devices WHERE group_id = ? AND revoked_at IS NULL').get(groupId)
    ).toEqual({ c: MAX_DEVICES_PER_GROUP });
    devices.push(approveRes1.status === 200 ? cand1.joiner : cand2.joiner);

    // New pair/init at the limit is rejected with 409 max_devices_reached
    const overLimitInit = await signedFetch({
      env,
      device: initiator,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 33_000,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        commitA: 'a'.repeat(64),
      },
    });
    expect(overLimitInit.status).toBe(409);
    expect(((await overLimitInit.json()) as { error: string }).error).toBe('max_devices_reached');

    // Spy on db.batch() sizes during a 50-packet push across all 16 active devices (15 recipients)
    const batchSizes: number[] = [];
    let failBatchAt: number | null = null;
    const spyDb = {
      ...env.DB,
      batch: async <T,>(stmts: Parameters<typeof env.DB.batch>[0]) => {
        batchSizes.push(stmts.length);
        if (failBatchAt !== null && batchSizes.length === failBatchAt) {
          throw new Error('simulated transient D1 failure');
        }
        return env.DB.batch<T>(stmts);
      },
    };
    const spyEnv: Env = { ...env, DB: spyDb };

    const fiftyPackets: EncryptedSyncPacket[] = [];
    for (let i = 1; i <= 50; i++) {
      fiftyPackets.push(
        await encryptSyncPayload({
          payload: { ...makePayload(initiator.deviceId, i, `Msg ${i}`), opId: `op-m7-fanout-${String(i).padStart(2, '0')}` },
          syncKey,
          groupId,
          keyEpoch: 1,
        })
      );
    }

    // Simulated mid-fanout failure must return 500 (zero false ACKs!), then retry succeeds cleanly
    failBatchAt = 2;
    const failedPush = await signedFetch({
      env: spyEnv,
      device: initiator,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 34_000,
      body: { packets: fiftyPackets },
    });
    expect(failedPush.status).toBe(500);
    failBatchAt = null;
    batchSizes.length = 0;

    const okPush = await signedFetch({
      env: spyEnv,
      device: initiator,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 34_100,
      body: { packets: fiftyPackets },
    });
    expect(okPush.status).toBe(200);
    const okJson = (await okPush.json()) as {
      acceptedOpIds: string[];
      rejectedOpIds: unknown[];
      deliveredTo: number;
    };
    expect(okJson.acceptedOpIds).toHaveLength(50);
    expect(okJson.rejectedOpIds).toEqual([]);
    expect(okJson.deliveredTo).toBe(MAX_DEVICES_PER_GROUP - 1);
    expect(batchSizes.length).toBeGreaterThan(1);
    for (const sz of batchSizes) {
      expect(sz).toBeLessThanOrEqual(MAX_FANOUT_STATEMENTS_PER_BATCH);
    }

    // Every recipient (all 15) receives ALL 50 packets in exact device_seq order
    for (let r = 1; r < devices.length; r++) {
      const pullRes = await signedFetch({
        env,
        device: devices[r],
        method: 'GET',
        path: '/v1/sync/pull?limit=50',
        nowMs: baseNow + 35_000 + r,
      });
      expect(pullRes.status).toBe(200);
      const pullJson = (await pullRes.json()) as { packets: EncryptedSyncPacket[]; hasMore: boolean };
      expect(pullJson.packets).toHaveLength(50);
      expect(pullJson.hasMore).toBe(false);
      expect(pullJson.packets.map((p) => p.deviceSeq)).toEqual(
        Array.from({ length: 50 }, (_, idx) => idx + 1)
      );
    }

    // Pre-existing oversized group fallback (> MAX_FANOUT_STATEMENTS_PER_BATCH recipients) still bounds every batch
    const bigGroupId = 'grp-m7-oversized-db-01';
    const bigSender = await makeDevice('m7-big-0');
    harness.raw
      .prepare('INSERT INTO groups (group_id, current_key_epoch, created_at, updated_at) VALUES (?, 1, ?, ?)')
      .run(bigGroupId, baseNow, baseNow);
    const insertDevStmt = harness.raw.prepare(
      'INSERT INTO devices (device_id, group_id, pub_sign_jwk, key_epoch_hint, created_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?)'
    );
    insertDevStmt.run(bigSender.deviceId, bigGroupId, JSON.stringify(bigSender.keys.signPublicJwk), baseNow, baseNow);
    for (let i = 1; i <= 210; i++) {
      insertDevStmt.run(`dev-big-peer-${String(i).padStart(3, '0')}`, bigGroupId, JSON.stringify(bigSender.keys.signPublicJwk), baseNow, baseNow);
    }
    batchSizes.length = 0;
    const bigPkt = await encryptSyncPayload({
      payload: { ...makePayload(bigSender.deviceId, 1, 'Big fanout'), opId: 'op-m7-big-fanout-01' },
      syncKey,
      groupId: bigGroupId,
      keyEpoch: 1,
    });
    const bigPush = await signedFetch({
      env: spyEnv,
      device: bigSender,
      method: 'POST',
      path: '/v1/sync/push',
      nowMs: baseNow + 36_000,
      body: { packets: [bigPkt] },
    });
    expect(bigPush.status).toBe(200);
    expect(await bigPush.json()).toMatchObject({ acceptedOpIds: ['op-m7-big-fanout-01'], deliveredTo: 210 });
    expect(batchSizes.length).toBeGreaterThanOrEqual(3);
    for (const sz of batchSizes) {
      expect(sz).toBeLessThanOrEqual(MAX_FANOUT_STATEMENTS_PER_BATCH);
    }
    expect(
      harness.raw.prepare('SELECT COUNT(*) AS c FROM packet_deliveries WHERE group_id = ? AND packet_id = ?').get(bigGroupId, 'op-m7-big-fanout-01')
    ).toEqual({ c: 210 });
  });

  it('M8: returns 400 invalid_encoding for malformed UTF-8 bodies without leaking raw bytes or breaking size/JSON checks', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Valid UTF-8 (incl. Malayalam) parses normally
    const validUtf8 = new TextEncoder().encode(JSON.stringify({ greeting: 'മലയാളം' }));
    const validRes = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/init`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: validUtf8,
      }),
      env,
      baseNow
    );
    // Reaches pairing version validation (400 unsupported_pairing_version), proving UTF-8 succeeded
    expect(validRes.status).toBe(400);
    expect(((await validRes.json()) as { error: string }).error).toBe('unsupported_pairing_version');

    // 2. Malformed UTF-8 bytes -> exact 400 invalid_encoding, never 500, no leaked bytes
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0xc0, 0xaf]);
    const badUtf8Res = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/init`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: invalidUtf8,
      }),
      env,
      baseNow
    );
    expect(badUtf8Res.status).toBe(400);
    expect(await badUtf8Res.json()).toEqual({
      error: 'invalid_encoding',
      message: 'Request body must be valid UTF-8.',
    });

    // 3. Malformed UTF-8 JSON-like body on oversized payload still returns 413 payload_too_large
    const oversizedBadUtf8 = new Uint8Array(70 * 1024);
    oversizedBadUtf8.fill(0xff);
    const overRes = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/init`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: oversizedBadUtf8,
      }),
      env,
      baseNow
    );
    expect(overRes.status).toBe(413);

    // 4. Valid UTF-8 malformed JSON still returns 400 invalid_json
    const badJsonRes = await handleRelayRequest(
      new Request(`${BASE_URL}/v1/pair/init`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: '{not-json',
      }),
      env,
      baseNow
    );
    expect(badJsonRes.status).toBe(400);
    expect(((await badJsonRes.json()) as { error: string }).error).toBe('invalid_json');

    // Coarse logs must contain only route/status/error, never raw bytes or exception details
    const combinedLogs = warnSpy.mock.calls.flat().join(' ');
    expect(combinedLogs).not.toContain('TypeError');
    expect(combinedLogs).not.toContain('TextDecoder');
    expect(combinedLogs).not.toContain('not-json');
  });

  it('M9: throttles last_seen_at writes to 10 min and runs bounded, safe, idempotent retention cleanup', async () => {
    const devA = await makeDevice('m9-active-a');
    const devB = await makeDevice('m9-active-b');
    const devRevOld = await makeDevice('m9-rev-old');
    const devSoloOld = await makeDevice('m9-solo-old');
    const devSoloPending = await makeDevice('m9-solo-pend');
    const devSoloPkt = await makeDevice('m9-solo-pkt');
    const devSoloFresh = await makeDevice('m9-solo-fresh');
    const activeGroup = 'grp-m9-active-01';
    const syncKey = await generateSyncGroupKey();

    await pairTwoDevices({ env, initiator: devA, joiner: devB, groupId: activeGroup, syncKey, keyEpoch: 1, nowMs: baseNow });
    await pairTwoDevices({ env, initiator: devA, joiner: devRevOld, groupId: activeGroup, syncKey, keyEpoch: 1, nowMs: baseNow + 2000 });
    expect(
      (await signedFetch({ env, device: devA, method: 'POST', path: `/v1/devices/${devRevOld.deviceId}/revoke`, nowMs: baseNow + 4000 })).status
    ).toBe(200);

    // 1. Throttle last_seen_at writes within LAST_SEEN_THROTTLE_MS (10 min)
    const initialLastSeen = (
      harness.raw.prepare('SELECT last_seen_at FROM devices WHERE device_id = ?').get(devA.deviceId) as { last_seen_at: number }
    ).last_seen_at;
    expect(
      (await signedFetch({ env, device: devA, method: 'GET', path: '/v1/devices', nowMs: initialLastSeen + 1000 })).status
    ).toBe(200);
    expect(
      (await signedFetch({ env, device: devA, method: 'GET', path: '/v1/devices', nowMs: initialLastSeen + LAST_SEEN_THROTTLE_MS - 1 })).status
    ).toBe(200);
    expect(
      harness.raw.prepare('SELECT last_seen_at FROM devices WHERE device_id = ?').get(devA.deviceId)
    ).toEqual({ last_seen_at: initialLastSeen });

    // Nonce replay and revocation still enforced while throttled
    const replayNonce = `m9-replay-${crypto.randomUUID()}`;
    expect((await signedFetch({ env, device: devA, method: 'GET', path: '/v1/devices', nowMs: initialLastSeen + 2000, nonce: replayNonce })).status).toBe(200);
    expect((await signedFetch({ env, device: devA, method: 'GET', path: '/v1/devices', nowMs: initialLastSeen + 2100, nonce: replayNonce })).status).toBe(401);
    expect((await signedFetch({ env, device: devRevOld, method: 'GET', path: '/v1/devices', nowMs: initialLastSeen + 2200 })).status).toBe(403);

    // Stale last_seen_at updates once interval passes
    const afterThrottle = initialLastSeen + LAST_SEEN_THROTTLE_MS;
    expect((await signedFetch({ env, device: devA, method: 'GET', path: '/v1/devices', nowMs: afterThrottle })).status).toBe(200);
    expect(
      harness.raw.prepare('SELECT last_seen_at FROM devices WHERE device_id = ?').get(devA.deviceId)
    ).toEqual({ last_seen_at: afterThrottle });

    // 2. Seed solo groups covering every preservation & pruning condition at cleanupNow = baseNow + 95d
    const cleanupNow = baseNow + INACTIVE_SOLO_GROUP_RETENTION_TTL_MS + 5 * 24 * 60 * 60 * 1000;
    const oldTs = baseNow;
    const insertGroup = harness.raw.prepare('INSERT INTO groups (group_id, current_key_epoch, created_at, updated_at) VALUES (?, 1, ?, ?)');
    const insertDev = harness.raw.prepare('INSERT INTO devices (device_id, group_id, pub_sign_jwk, key_epoch_hint, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, 1, ?, ?, ?)');

    // (a) Expired inactive solo group -> MUST BE DELETED
    insertGroup.run('grp-m9-solo-old', oldTs, oldTs);
    insertDev.run(devSoloOld.deviceId, 'grp-m9-solo-old', JSON.stringify(devSoloOld.keys.signPublicJwk), oldTs, oldTs, null);

    // (b) Fresh solo group -> MUST BE PRESERVED
    insertGroup.run('grp-m9-solo-fresh', oldTs, oldTs);
    insertDev.run(devSoloFresh.deviceId, 'grp-m9-solo-fresh', JSON.stringify(devSoloFresh.keys.signPublicJwk), oldTs, cleanupNow - 1000, null);

    // (c) Old solo group WITH valid unexpired pending pairing -> MUST BE PRESERVED
    insertGroup.run('grp-m9-solo-pend', oldTs, oldTs);
    insertDev.run(devSoloPending.deviceId, 'grp-m9-solo-pend', JSON.stringify(devSoloPending.keys.signPublicJwk), oldTs, oldTs, null);
    harness.raw
      .prepare('INSERT INTO pairings (pairing_id, lookup_id, group_id, initiator_device_id, initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run('pair-m9-valid-01', 'a'.repeat(64), 'grp-m9-solo-pend', devSoloPending.deviceId, '{"v":2,"commitA":"' + 'b'.repeat(64) + '"}', JSON.stringify(devSoloPending.keys.signPublicJwk), 'waiting', cleanupNow - 1000, cleanupNow + 60_000);

    // (d) Old solo group WITH unexpired unacknowledged packet -> MUST BE PRESERVED
    insertGroup.run('grp-m9-solo-pkt', oldTs, oldTs);
    insertDev.run(devSoloPkt.deviceId, 'grp-m9-solo-pkt', JSON.stringify(devSoloPkt.keys.signPublicJwk), oldTs, oldTs, null);
    harness.raw
      .prepare('INSERT INTO packets (group_id, packet_id, sender_device_id, device_seq, key_epoch, iv, ciphertext, aad, byte_size, created_at, expires_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?, 10, ?, ?)')
      .run('grp-m9-solo-pkt', 'pkt-m9-live-01', devSoloPkt.deviceId, 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAA==', '{}', cleanupNow - 1000, cleanupNow + 60_000);
    harness.raw
      .prepare('INSERT INTO packet_deliveries (group_id, packet_id, recipient_device_id, created_at) VALUES (?, ?, ?, ?)')
      .run('grp-m9-solo-pkt', 'pkt-m9-live-01', devSoloPkt.deviceId, cleanupNow - 1000);

    // (e) Revoked device < 90d in active group MUST be preserved; revoked device >= 90d MUST be pruned
    const devRevRecent = await makeDevice('m9-rev-recent');
    insertDev.run(devRevRecent.deviceId, activeGroup, JSON.stringify(devRevRecent.keys.signPublicJwk), oldTs, oldTs, cleanupNow - REVOKED_DEVICE_RETENTION_TTL_MS + 1000);

    // (f) Bounded cleanup check: 5 expired pairings with batchLimit = 2 drains across 3 runs
    for (let i = 0; i < 5; i++) {
      harness.raw
        .prepare('INSERT INTO pairings (pairing_id, lookup_id, group_id, initiator_device_id, initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
        .run(`pair-m9-exp-${i}`, `${i}`.repeat(64), activeGroup, devA.deviceId, '{}', '{}', 'waiting', oldTs, cleanupNow - 1000);
    }

    const run1 = await runCleanup(env, cleanupNow, 2);
    expect(run1.expiredPairingsDeleted).toBe(2);
    expect(run1.revokedDevicesDeleted).toBe(1);
    expect(run1.inactiveGroupsDeleted).toBe(1);

    const run2 = await runCleanup(env, cleanupNow, 2);
    expect(run2.expiredPairingsDeleted).toBe(2);
    const run3 = await runCleanup(env, cleanupNow, 2);
    expect(run3.expiredPairingsDeleted).toBe(1);

    // Idempotent subsequent run deletes nothing
    const run4 = await runCleanup(env, cleanupNow, 2);
    expect(run4.expiredPairingsDeleted).toBe(0);
    expect(run4.revokedDevicesDeleted).toBe(0);
    expect(run4.inactiveGroupsDeleted).toBe(0);

    // Verify exact final state & FK integrity
    expect(harness.raw.prepare('SELECT group_id FROM groups WHERE group_id = ?').get('grp-m9-solo-old')).toBeUndefined();
    expect(harness.raw.prepare('SELECT device_id FROM devices WHERE device_id = ?').get(devSoloOld.deviceId)).toBeUndefined();
    expect(harness.raw.prepare('SELECT device_id FROM devices WHERE device_id = ?').get(devRevOld.deviceId)).toBeUndefined();
    expect(harness.raw.prepare('SELECT device_id FROM devices WHERE device_id = ?').get(devRevRecent.deviceId)).toBeDefined();
    expect(harness.raw.prepare('SELECT group_id FROM groups WHERE group_id = ?').get(activeGroup)).toBeDefined();
    expect(harness.raw.prepare('SELECT group_id FROM groups WHERE group_id = ?').get('grp-m9-solo-fresh')).toBeDefined();
    expect(harness.raw.prepare('SELECT group_id FROM groups WHERE group_id = ?').get('grp-m9-solo-pend')).toBeDefined();
    expect(harness.raw.prepare('SELECT group_id FROM groups WHERE group_id = ?').get('grp-m9-solo-pkt')).toBeDefined();
    expect(harness.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('M11: rejects reusing an ephemeral pairing ECDH key as the permanent identity ECDH key during reveal', async () => {
    const devA = await makeDevice('m11-a');
    const devB = await makeDevice('m11-b');
    const groupId = 'grp-m11-eph-check-01';

    // Case 1: Initiator attempts to commit/reveal idEcdhPubA === ePubA
    const ephA = await generateEphemeralEcdhKeyPair();
    const nonceA = generatePairingNonce();
    const code1 = generatePairingCode();
    const lookup1 = await computePairingLookupId(code1);
    const commitA1 = await computePairingCommitA({
      groupId,
      initiatorDeviceId: devA.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      idEcdhPubA: ephA.publicJwk,
      ePubA: ephA.publicJwk,
      nonceA,
    });
    const init1 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookup1,
        groupId,
        commitA: commitA1,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(init1.status).toBe(201);
    const { pairingId: p1 } = (await init1.json()) as { pairingId: string };

    const ephB1 = await generateEphemeralEcdhKeyPair();
    const nonceB1 = generatePairingNonce();
    const commitB1 = await computePairingCommitB({
      claimerDeviceId: devB.deviceId,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubB: devB.keys.ecdhPublicJwk,
      ePubB: ephB1.publicJwk,
      nonceB: nonceB1,
    });
    expect(
      (
        await signedFetch({
          env,
          device: devB,
          method: 'POST',
          path: '/v1/pair/claim',
          nowMs: baseNow + 100,
          ip: '203.0.113.111',
          body: {
            v: PAIRING_PROTOCOL_VERSION,
            lookupId: lookup1,
            commitB: commitB1,
            pubSignB: devB.keys.signPublicJwk,
          },
        })
      ).status
    ).toBe(200);

    const sigA1 = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: canonicalizePairingRevealAMessage({
        pairingId: p1,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devB.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devB.keys.signPublicJwk,
        idEcdhPubA: ephA.publicJwk,
        commitA: commitA1,
        commitB: commitB1,
        ePubA: ephA.publicJwk,
        nonceA,
      }),
    });
    const badRevealA = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/pair/${p1}/reveal`,
      nowMs: baseNow + 200,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'initiator',
        ePubA: ephA.publicJwk,
        idEcdhPubA: ephA.publicJwk,
        nonceA,
        sigA: sigA1,
      },
    });
    expect(badRevealA.status).toBe(400);
    expect(((await badRevealA.json()) as { error: string }).error).toBe('invalid_jwk');

    // Case 2: Claimer attempts to commit/reveal idEcdhPubB === ePubB
    const ephA2 = await generateEphemeralEcdhKeyPair();
    const nonceA2 = generatePairingNonce();
    const code2 = generatePairingCode();
    const lookup2 = await computePairingLookupId(code2);
    const commitA2 = await computePairingCommitA({
      groupId,
      initiatorDeviceId: devA.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      ePubA: ephA2.publicJwk,
      nonceA: nonceA2,
    });
    const init2 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 1000,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookup2,
        groupId,
        commitA: commitA2,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(init2.status).toBe(201);
    const { pairingId: p2 } = (await init2.json()) as { pairingId: string };

    const ephB2 = await generateEphemeralEcdhKeyPair();
    const nonceB2 = generatePairingNonce();
    const commitB2 = await computePairingCommitB({
      claimerDeviceId: devB.deviceId,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubB: ephB2.publicJwk,
      ePubB: ephB2.publicJwk,
      nonceB: nonceB2,
    });
    expect(
      (
        await signedFetch({
          env,
          device: devB,
          method: 'POST',
          path: '/v1/pair/claim',
          nowMs: baseNow + 1100,
          ip: '203.0.113.112',
          body: {
            v: PAIRING_PROTOCOL_VERSION,
            lookupId: lookup2,
            commitB: commitB2,
            pubSignB: devB.keys.signPublicJwk,
          },
        })
      ).status
    ).toBe(200);

    const sigA2 = await signCanonicalMessage({
      privateKey: devA.keys.signPrivateKey,
      message: canonicalizePairingRevealAMessage({
        pairingId: p2,
        groupId,
        initiatorDeviceId: devA.deviceId,
        claimerDeviceId: devB.deviceId,
        pubSignA: devA.keys.signPublicJwk,
        pubSignB: devB.keys.signPublicJwk,
        idEcdhPubA: devA.keys.ecdhPublicJwk,
        commitA: commitA2,
        commitB: commitB2,
        ePubA: ephA2.publicJwk,
        nonceA: nonceA2,
      }),
    });
    expect(
      (
        await signedFetch({
          env,
          device: devA,
          method: 'POST',
          path: `/v1/pair/${p2}/reveal`,
          nowMs: baseNow + 1200,
          body: {
            v: PAIRING_PROTOCOL_VERSION,
            role: 'initiator',
            ePubA: ephA2.publicJwk,
            idEcdhPubA: devA.keys.ecdhPublicJwk,
            nonceA: nonceA2,
            sigA: sigA2,
          },
        })
      ).status
    ).toBe(200);

    const transcript2: PairingTranscriptFields = {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId: p2,
      groupId,
      initiatorDeviceId: devA.deviceId,
      claimerDeviceId: devB.deviceId,
      pubSignA: devA.keys.signPublicJwk,
      pubSignB: devB.keys.signPublicJwk,
      idEcdhPubA: devA.keys.ecdhPublicJwk,
      idEcdhPubB: ephB2.publicJwk,
      commitA: commitA2,
      commitB: commitB2,
      ePubA: ephA2.publicJwk,
      ePubB: ephB2.publicJwk,
      nonceA: nonceA2,
      nonceB: nonceB2,
    };
    const sigB2 = await signCanonicalMessage({
      privateKey: devB.keys.signPrivateKey,
      message: canonicalizePairingTranscript(transcript2),
    });
    const badRevealB = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: `/v1/pair/${p2}/reveal`,
      nowMs: baseNow + 1300,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        role: 'claimer',
        ePubB: ephB2.publicJwk,
        idEcdhPubB: ephB2.publicJwk,
        nonceB: nonceB2,
        sigB: sigB2,
      },
    });
    expect(badRevealB.status).toBe(400);
    expect(((await badRevealB.json()) as { error: string }).error).toBe('invalid_jwk');
  });

  it('F2/F3/F12: fails closed on short PAIRING_LOOKUP_SECRET, missing/misspelled ENVIRONMENT, ALLOW_INSECURE_HTTP outside dev/test, and isolates member nonces', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const devA = await makeDevice('f2-a');
    const code = generatePairingCode();
    const lookupId = await computePairingLookupId(code);
    const baseBody = {
      v: PAIRING_PROTOCOL_VERSION,
      lookupId,
      groupId: 'grp-f2f3-01',
      commitA: 'a'.repeat(64),
      pubSignA: devA.keys.signPublicJwk,
    };

    // Phase 3C-1 (F2): missing, empty, whitespace-only, or too-short PAIRING_LOOKUP_SECRET
    // must fail closed with 500 server_misconfigured in EVERY environment — even when RATE_LIMIT_SALT is valid.
    for (const envName of ['production', 'development', 'test'] as const) {
      for (const badSecret of [
        undefined,
        '',
        '   ',
        ' '.repeat(24),
        'short',
        '123456789012345',
        '   abc   ',
      ]) {
        const res = await signedFetch({
          env: { ...env, ENVIRONMENT: envName, PAIRING_LOOKUP_SECRET: badSecret },
          device: devA,
          method: 'POST',
          path: '/v1/pair/init',
          nowMs: baseNow,
          body: baseBody,
        });
        expect(res.status, `${envName}:${String(badSecret)}`).toBe(500);
        expect(((await res.json()) as { error: string }).error).toBe('server_misconfigured');
      }
    }

    // F3: missing, empty, or misspelled ENVIRONMENT without valid RATE_LIMIT_SALT must fail closed
    for (const envName of [undefined, '', 'prod', 'staging', 'producton']) {
      const res = await signedFetch({
        env: { ...env, ENVIRONMENT: envName, RATE_LIMIT_SALT: '' },
        device: devA,
        method: 'POST',
        path: '/v1/pair/init',
        nowMs: baseNow,
        body: baseBody,
      });
      expect(res.status, String(envName)).toBe(500);
      expect(((await res.json()) as { error: string }).error).toBe('server_misconfigured');
    }

    // ALLOW_INSECURE_HTTP must NOT permit HTTP outside explicit development/test
    for (const envName of ['production', 'staging', undefined]) {
      const httpRes = await handleRelayRequest(
        new Request('http://relay.imthereader.example.com/v1/health'),
        { ...env, ENVIRONMENT: envName, ALLOW_INSECURE_HTTP: 'true' },
        baseNow
      );
      expect(httpRes.status, String(envName)).toBe(400);
      expect(((await httpRes.json()) as { error: string }).error).toBe('https_required');
    }

    // Explicit development/test still permits dev salt when RATE_LIMIT_SALT is omitted
    const devRes = await signedFetch({
      env: { ...env, ENVIRONMENT: 'test', RATE_LIMIT_SALT: '' },
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: baseBody,
    });
    expect(devRes.status).toBe(201);
    const devStored = harness.raw
      .prepare('SELECT lookup_id FROM pairings WHERE group_id = ?')
      .get('grp-f2f3-01') as { lookup_id: string };

    // Valid dedicated PAIRING_LOOKUP_SECRET produces a deterministic HMAC independent of RATE_LIMIT_SALT.
    const devB = await makeDevice('f2-b');
    const codeB = generatePairingCode();
    const lookupB = await computePairingLookupId(codeB);
    const { derivePairingStorageLookupId } = await import('../src/auth.ts');
    const dedicatedEnv: Env = {
      ...env,
      PAIRING_LOOKUP_SECRET: 'dedicated-secret-0123456789abcdef0123456789abcdef',
    };
    const rotatedSaltEnv: Env = {
      ...dedicatedEnv,
      RATE_LIMIT_SALT: 'completely-different-rate-limit-salt-9876543210abcdef',
    };
    expect(await derivePairingStorageLookupId(lookupB, dedicatedEnv)).toBe(
      await derivePairingStorageLookupId(lookupB, rotatedSaltEnv)
    );
    expect(await derivePairingStorageLookupId(lookupB, dedicatedEnv)).not.toBe(
      await derivePairingStorageLookupId(lookupB, env)
    );

    const rBase = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 100,
      ip: '203.0.113.19',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookupB,
        groupId: 'grp-f2f3-02',
        commitA: 'b'.repeat(64),
        pubSignA: devB.keys.signPublicJwk,
      },
    });
    expect(rBase.status).toBe(201);
    const rowBase = harness.raw
      .prepare('SELECT lookup_id FROM pairings WHERE group_id = ?')
      .get('grp-f2f3-02') as { lookup_id: string };
    expect(rowBase.lookup_id).not.toBe(devStored.lookup_id);

    const devC = await makeDevice('f2-c');
    const rDedicated = await signedFetch({
      env: dedicatedEnv,
      device: devC,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 200,
      ip: '203.0.113.20',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookupB,
        groupId: 'grp-f2f3-03',
        commitA: 'c'.repeat(64),
        pubSignA: devC.keys.signPublicJwk,
      },
    });
    expect(rDedicated.status).toBe(201);
    const rowDedicated = harness.raw
      .prepare('SELECT lookup_id FROM pairings WHERE group_id = ?')
      .get('grp-f2f3-03') as { lookup_id: string };
    expect(rowDedicated.lookup_id).not.toBe(rowBase.lookup_id);

    // Changing RATE_LIMIT_SALT does not prevent claiming a slot created with the same PAIRING_LOOKUP_SECRET.
    const devClaim = await makeDevice('f2-claim');
    const claimWithRotatedSalt = await signedFetch({
      env: rotatedSaltEnv,
      device: devClaim,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 250,
      ip: '203.0.113.21',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: lookupB,
        commitB: 'd'.repeat(64),
        pubSignB: devClaim.keys.signPublicJwk,
      },
    });
    expect(claimWithRotatedSalt.status).toBe(200);

    // F12: Member nonce scope prefixed with `member:` prevents overlap with `init:` namespace
    const trickyDevice: TestDevice = {
      deviceId: 'init:victim-dev-01',
      keys: await generateDeviceIdentityKeys(),
    };
    const sharedNonce = 'shared-nonce-0123456789abcdef';
    const trickyInit = await signedFetch({
      env,
      device: trickyDevice,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 300,
      ip: '203.0.113.21',
      nonce: sharedNonce,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId: 'grp-nonce-iso-01',
        commitA: 'd'.repeat(64),
        pubSignA: trickyDevice.keys.signPublicJwk,
      },
    });
    expect(trickyInit.status).toBe(201);
    const trickyList = await signedFetch({
      env,
      device: trickyDevice,
      method: 'GET',
      path: '/v1/devices',
      nowMs: baseNow + 400,
      nonce: sharedNonce,
    });
    expect(trickyList.status).toBe(200);
    const nonceRows = harness.raw
      .prepare('SELECT device_id FROM request_nonces WHERE nonce = ? ORDER BY device_id ASC')
      .all(sharedNonce) as Array<{ device_id: string }>;
    expect(nonceRows).toEqual([
      { device_id: 'init:init:victim-dev-01' },
      { device_id: 'member:init:victim-dev-01' },
    ]);
  });

  it('F5/M5/F12: handles concurrent approve/claim/init atomically, rate-limits existing-group init, leaves legacy v1 rows untouched, blocks v1 downgrade on all routes, and enforces revoked-before-pickup', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const initiator = await makeDevice('f5-init');
    const claimer1 = await makeDevice('f5-c1');
    const claimer2 = await makeDevice('f5-c2');
    const groupId = 'grp-f5-race-01';
    const syncKey = await generateSyncGroupKey();

    // Bootstrap group
    const initCode0 = generatePairingCode();
    const initLookup0 = await computePairingLookupId(initCode0);
    const ephA0 = await generateEphemeralEcdhKeyPair();
    const nonceA0 = generatePairingNonce();
    const commitA0 = await computePairingCommitA({
      groupId,
      initiatorDeviceId: initiator.deviceId,
      pubSignA: initiator.keys.signPublicJwk,
      idEcdhPubA: initiator.keys.ecdhPublicJwk,
      ePubA: ephA0.publicJwk,
      nonceA: nonceA0,
    });
    const init0Res = await signedFetch({
      env,
      device: initiator,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId: initLookup0,
        groupId,
        commitA: commitA0,
        pubSignA: initiator.keys.signPublicJwk,
      },
    });
    expect(init0Res.status).toBe(201);
    const { pairingId: p0 } = (await init0Res.json()) as { pairingId: string };

    // Concurrent claim on the same code: exactly 1 succeeds (200), other gets 409 (never 500)
    const ephB1 = await generateEphemeralEcdhKeyPair();
    const nonceB1 = generatePairingNonce();
    const commitB1 = await computePairingCommitB({
      claimerDeviceId: claimer1.deviceId,
      pubSignB: claimer1.keys.signPublicJwk,
      idEcdhPubB: claimer1.keys.ecdhPublicJwk,
      ePubB: ephB1.publicJwk,
      nonceB: nonceB1,
    });
    const ephB2 = await generateEphemeralEcdhKeyPair();
    const nonceB2 = generatePairingNonce();
    const commitB2 = await computePairingCommitB({
      claimerDeviceId: claimer2.deviceId,
      pubSignB: claimer2.keys.signPublicJwk,
      idEcdhPubB: claimer2.keys.ecdhPublicJwk,
      ePubB: ephB2.publicJwk,
      nonceB: nonceB2,
    });
    const [claimRes1, claimRes2] = await Promise.all([
      signedFetch({
        env,
        device: claimer1,
        method: 'POST',
        path: '/v1/pair/claim',
        nowMs: baseNow + 100,
        ip: '203.0.113.31',
        body: { v: PAIRING_PROTOCOL_VERSION, lookupId: initLookup0, commitB: commitB1, pubSignB: claimer1.keys.signPublicJwk },
      }),
      signedFetch({
        env,
        device: claimer2,
        method: 'POST',
        path: '/v1/pair/claim',
        nowMs: baseNow + 100,
        ip: '203.0.113.32',
        body: { v: PAIRING_PROTOCOL_VERSION, lookupId: initLookup0, commitB: commitB2, pubSignB: claimer2.keys.signPublicJwk },
      }),
    ]);
    expect([claimRes1.status, claimRes2.status].sort()).toEqual([200, 409]);
    const winner = claimRes1.status === 200 ? { dev: claimer1, eph: ephB1, nonce: nonceB1, commit: commitB1 } : { dev: claimer2, eph: ephB2, nonce: nonceB2, commit: commitB2 };

    // Downgrade v:1 rejected on existing-group init, reveal, and approve
    expect(
      (await signedFetch({ env, device: initiator, method: 'POST', path: '/v1/pair/init', nowMs: baseNow + 150, body: { v: 1, lookupId: await computePairingLookupId(generatePairingCode()), groupId, commitA: 'a'.repeat(64) } })).status
    ).toBe(400);
    expect(
      (await signedFetch({ env, device: initiator, method: 'POST', path: `/v1/pair/${p0}/reveal`, nowMs: baseNow + 160, body: { v: 1, role: 'initiator' } })).status
    ).toBe(400);
    expect(
      (await signedFetch({ env, device: initiator, method: 'POST', path: `/v1/pair/${p0}/approve`, nowMs: baseNow + 170, body: { v: 1 } })).status
    ).toBe(400);

    // Complete reveals on winning claimer
    const sigA0 = await signCanonicalMessage({
      privateKey: initiator.keys.signPrivateKey,
      message: canonicalizePairingRevealAMessage({
        pairingId: p0,
        groupId,
        initiatorDeviceId: initiator.deviceId,
        claimerDeviceId: winner.dev.deviceId,
        pubSignA: initiator.keys.signPublicJwk,
        pubSignB: winner.dev.keys.signPublicJwk,
        idEcdhPubA: initiator.keys.ecdhPublicJwk,
        commitA: commitA0,
        commitB: winner.commit,
        ePubA: ephA0.publicJwk,
        nonceA: nonceA0,
      }),
    });
    expect(
      (await signedFetch({ env, device: initiator, method: 'POST', path: `/v1/pair/${p0}/reveal`, nowMs: baseNow + 200, body: { v: PAIRING_PROTOCOL_VERSION, role: 'initiator', ePubA: ephA0.publicJwk, idEcdhPubA: initiator.keys.ecdhPublicJwk, nonceA: nonceA0, sigA: sigA0 } })).status
    ).toBe(200);
    const transcript0: PairingTranscriptFields = {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId: p0,
      groupId,
      initiatorDeviceId: initiator.deviceId,
      claimerDeviceId: winner.dev.deviceId,
      pubSignA: initiator.keys.signPublicJwk,
      pubSignB: winner.dev.keys.signPublicJwk,
      idEcdhPubA: initiator.keys.ecdhPublicJwk,
      idEcdhPubB: winner.dev.keys.ecdhPublicJwk,
      commitA: commitA0,
      commitB: winner.commit,
      ePubA: ephA0.publicJwk,
      ePubB: winner.eph.publicJwk,
      nonceA: nonceA0,
      nonceB: winner.nonce,
    };
    const transcriptHash0 = await computePairingTranscriptHash(transcript0);
    const sigB0 = await signCanonicalMessage({
      privateKey: winner.dev.keys.signPrivateKey,
      message: canonicalizePairingTranscript(transcript0),
    });
    expect(
      (await signedFetch({ env, device: winner.dev, method: 'POST', path: `/v1/pair/${p0}/reveal`, nowMs: baseNow + 300, body: { v: PAIRING_PROTOCOL_VERSION, role: 'claimer', ePubB: winner.eph.publicJwk, idEcdhPubB: winner.dev.keys.ecdhPublicJwk, nonceB: winner.nonce, sigB: sigB0 } })).status
    ).toBe(200);

    // Concurrent duplicate approve on the SAME pairingId: exactly 1 returns 200, other returns 409 (never 500)
    const wrapKey0 = await derivePairingWrapKey({
      ephemeralPrivateKey: ephA0.privateKey,
      peerEphemeralPubJwk: winner.eph.publicJwk,
      rawCode: initCode0,
      lookupId: initLookup0,
      transcriptHash: transcriptHash0,
    });
    const wrapped0 = await wrapSyncKeyWithKey({
      syncKey,
      wrapKey: wrapKey0,
      purpose: 'pair_wrap',
      contextId: p0,
      fromDeviceId: initiator.deviceId,
      toDeviceId: winner.dev.deviceId,
      keyEpoch: 1,
      version: PAIRING_PROTOCOL_VERSION,
      transcriptHash: transcriptHash0,
    });
    const rosterSig0 = await signSyncRequest({
      privateKey: initiator.keys.signPrivateKey,
      method: 'POST',
      path: `/roster/${groupId}`,
      bodyText: '',
      timestampMs: baseNow + 400,
      nonce: `r-f5-${crypto.randomUUID()}`,
    });
    const [app1, app2] = await Promise.all([
      signedFetch({ env, device: initiator, method: 'POST', path: `/v1/pair/${p0}/approve`, nowMs: baseNow + 400, body: { v: PAIRING_PROTOCOL_VERSION, claimerDeviceId: winner.dev.deviceId, claimerPubSignJwk: winner.dev.keys.signPublicJwk, wrappedBundle: wrapped0, rosterSig: rosterSig0 } }),
      signedFetch({ env, device: initiator, method: 'POST', path: `/v1/pair/${p0}/approve`, nowMs: baseNow + 400, body: { v: PAIRING_PROTOCOL_VERSION, claimerDeviceId: winner.dev.deviceId, claimerPubSignJwk: winner.dev.keys.signPublicJwk, wrappedBundle: wrapped0, rosterSig: rosterSig0 } }),
    ]);
    expect([app1.status, app2.status].sort()).toEqual([200, 409]);

    // Revoked-before-pickup: revoking approved claimer before /result returns 403 and deletes row
    expect(
      (await signedFetch({ env, device: initiator, method: 'POST', path: `/v1/devices/${winner.dev.deviceId}/revoke`, nowMs: baseNow + 500 })).status
    ).toBe(200);
    // Re-insert approved pairing pointing at the now-revoked device to test /result's explicit revoked guard
    harness.raw
      .prepare('INSERT INTO pairings (pairing_id, lookup_id, group_id, initiator_device_id, initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts, claimer_device_id, claimer_e_pub_jwk, claimer_pub_sign_jwk, wrapped_bundle_json, roster_sig, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'pair-rev-pickup-01',
        'f'.repeat(64),
        groupId,
        initiator.deviceId,
        JSON.stringify({ v: 2, commitA: commitA0, revealA: { v: 2, ePubA: ephA0.publicJwk, idEcdhPubA: initiator.keys.ecdhPublicJwk, nonceA: nonceA0, sigA: sigA0 } }),
        JSON.stringify(initiator.keys.signPublicJwk),
        'approved',
        winner.dev.deviceId,
        JSON.stringify({ v: 2, commitB: winner.commit, revealB: { v: 2, ePubB: winner.eph.publicJwk, idEcdhPubB: winner.dev.keys.ecdhPublicJwk, nonceB: winner.nonce, sigB: sigB0 } }),
        JSON.stringify(winner.dev.keys.signPublicJwk),
        JSON.stringify(wrapped0),
        rosterSig0,
        baseNow + 400,
        baseNow + 60_000
      );
    const revPickup = await signedFetch({ env, device: winner.dev, method: 'GET', path: '/v1/pair/pair-rev-pickup-01/result', nowMs: baseNow + 600 });
    expect(revPickup.status).toBe(403);
    expect(((await revPickup.json()) as { error: string }).error).toBe('device_revoked');
    expect(harness.raw.prepare('SELECT pairing_id FROM pairings WHERE pairing_id = ?').get('pair-rev-pickup-01')).toBeUndefined();

    // F12: Legacy v1 waiting pairing row returns 409 pairing_incompatible WITHOUT mutating status to 'claimed'
    const legacyLookupClient = await computePairingLookupId(generatePairingCode());
    const legacyStorageLookup = await (await import('../src/auth.ts')).derivePairingStorageLookupId(legacyLookupClient, env);
    harness.raw
      .prepare('INSERT INTO pairings (pairing_id, lookup_id, group_id, initiator_device_id, initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run('pair-legacy-v1-01', legacyStorageLookup, groupId, initiator.deviceId, JSON.stringify({ kty: 'EC', crv: 'P-256' }), JSON.stringify(initiator.keys.signPublicJwk), 'waiting', baseNow, baseNow + 60_000);
    const legacyJoiner = await makeDevice('f12-leg');
    const legacyClaimRes = await signedFetch({
      env,
      device: legacyJoiner,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 700,
      ip: '203.0.113.33',
      body: { v: PAIRING_PROTOCOL_VERSION, lookupId: legacyLookupClient, commitB: 'e'.repeat(64), pubSignB: legacyJoiner.keys.signPublicJwk },
    });
    expect(legacyClaimRes.status).toBe(409);
    expect(((await legacyClaimRes.json()) as { error: string }).error).toBe('pairing_incompatible');
    expect(harness.raw.prepare('SELECT status, claimer_device_id FROM pairings WHERE pairing_id = ?').get('pair-legacy-v1-01')).toEqual({
      status: 'waiting',
      claimer_device_id: null,
    });

    // F5: Concurrent pair/init requests beyond PAIR_MAX_ACTIVE_PER_GROUP (5) never exceed 5 active slots
    harness.raw.prepare('DELETE FROM pairings WHERE group_id = ?').run(groupId);
    const initResults = await Promise.all(
      Array.from({ length: 8 }, async (_, idx) =>
        signedFetch({
          env,
          device: initiator,
          method: 'POST',
          path: '/v1/pair/init',
          nowMs: baseNow + 1000 + idx,
          ip: `198.51.100.${50 + idx}`,
          body: {
            v: PAIRING_PROTOCOL_VERSION,
            lookupId: await computePairingLookupId(generatePairingCode()),
            groupId,
            commitA: 'a'.repeat(64),
          },
        })
      )
    );
    expect(initResults.filter((r) => r.status === 201)).toHaveLength(5);
    expect(initResults.filter((r) => r.status === 429)).toHaveLength(3);
    expect(
      harness.raw.prepare("SELECT COUNT(*) AS c FROM pairings WHERE group_id = ? AND status IN ('waiting','claimed')").get(groupId)
    ).toEqual({ c: 5 });

    // M5: Existing-group pair_init_existing rate limit triggers at 21st call from same IP in 10 min
    harness.raw.prepare('DELETE FROM pairings WHERE group_id = ?').run(groupId);
    let hitRateLimit = false;
    for (let i = 0; i < 21; i++) {
      const r = await signedFetch({
        env,
        device: initiator,
        method: 'POST',
        path: '/v1/pair/init',
        nowMs: baseNow + 2000 + i,
        ip: '198.51.100.88',
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          lookupId: await computePairingLookupId(generatePairingCode()),
          groupId,
          commitA: 'a'.repeat(64),
        },
      });
      if (r.status === 201 && i % 4 === 0) {
        harness.raw.prepare('DELETE FROM pairings WHERE group_id = ?').run(groupId);
      }
      if (r.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    expect(hitRateLimit).toBe(true);
  });

  it('L-new: enforces atomic rotationToken idempotency on POST /v1/sync/epoch and rejects conflicting/stale/joined replays', async () => {
    const devA = await makeDevice('lnew-a');
    const devB = await makeDevice('lnew-b');
    const devC = await makeDevice('lnew-c');
    const devD = await makeDevice('lnew-d');
    const groupId = 'grp-lnew-epoch-01';
    const syncKeyV1 = await generateSyncGroupKey();
    const syncKeyV2 = await generateSyncGroupKey();

    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devB,
      groupId,
      syncKey: syncKeyV1,
      keyEpoch: 1,
      nowMs: baseNow,
    });
    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devC,
      groupId,
      syncKey: syncKeyV1,
      keyEpoch: 1,
      nowMs: baseNow + 1000,
    });

    const tokA1 = 'a'.repeat(64);
    const tokA2 = 'b'.repeat(64);
    const tokC1 = 'c'.repeat(64);

    // 1. Malformed rotationToken rejected with 400 invalid_hash
    for (const bad of [null, '', 'short', 'A'.repeat(64), 'z'.repeat(64)]) {
      const res = await signedFetch({
        env,
        device: devA,
        method: 'POST',
        path: '/v1/sync/epoch',
        nowMs: baseNow + 2000,
        body: { newKeyEpoch: 2, rotationToken: bad },
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_hash');
    }

    // 2. Initial advance 1 -> 2 with tokA1 succeeds (idempotentReplay: false)
    const firstAdv = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 2100,
      body: { newKeyEpoch: 2, rotationToken: tokA1 },
    });
    expect(firstAdv.status).toBe(200);
    expect(await firstAdv.json()).toEqual({
      groupId,
      currentKeyEpoch: 2,
      idempotentReplay: false,
      rotationToken: tokA1,
    });

    // 3. Duplicate retry by same device with exact same tokA1 succeeds (idempotentReplay: true)
    //    even if devices.key_epoch_hint was still stale (self-heals hint).
    harness.raw
      .prepare('UPDATE devices SET key_epoch_hint = 1 WHERE device_id = ?')
      .run(devA.deviceId);
    const replayOk = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 2200,
      body: { newKeyEpoch: 2, rotationToken: tokA1 },
    });
    expect(replayOk.status).toBe(200);
    expect(await replayOk.json()).toEqual({
      groupId,
      currentKeyEpoch: 2,
      idempotentReplay: true,
      rotationToken: tokA1,
    });
    expect(
      harness.raw
        .prepare('SELECT key_epoch_hint FROM devices WHERE device_id = ?')
        .get(devA.deviceId)
    ).toEqual({ key_epoch_hint: 2 });

    // 4. Duplicate request WITHOUT rotationToken is strictly rejected with 409
    const noTok = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 2300,
      body: { newKeyEpoch: 2 },
    });
    expect(noTok.status).toBe(409);

    // 5. Same device with conflicting rotationToken tokA2 rejected with 409
    const conflictTok = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 2400,
      body: { newKeyEpoch: 2, rotationToken: tokA2 },
    });
    expect(conflictTok.status).toBe(409);

    // 6. Different device C replaying A's tokA1 or its own tokC1 rejected with 409
    for (const tok of [tokA1, tokC1]) {
      const otherRes = await signedFetch({
        env,
        device: devC,
        method: 'POST',
        path: '/v1/sync/epoch',
        nowMs: baseNow + 2500,
        body: { newKeyEpoch: 2, rotationToken: tok },
      });
      expect(otherRes.status).toBe(409);
    }

    // 7. Newly joined device D (whose key_epoch_hint is initialized to 2) cannot replay epoch 2
    await pairTwoDevices({
      env,
      initiator: devA,
      joiner: devD,
      groupId,
      syncKey: syncKeyV2,
      keyEpoch: 2,
      nowMs: baseNow + 3000,
      ipInit: '203.0.113.9',
      ipClaim: '203.0.113.10',
    });
    for (const body of [{ newKeyEpoch: 2 }, { newKeyEpoch: 2, rotationToken: tokA1 }]) {
      const dRes = await signedFetch({
        env,
        device: devD,
        method: 'POST',
        path: '/v1/sync/epoch',
        nowMs: baseNow + 4000,
        body,
      });
      expect(dRes.status).toBe(409);
    }

    // 8. Once epoch advances 2 -> 3 via revokeDevice({ newKeyEpoch: 3 }), old tokA1 is rejected
    //    AND tokenless revoke-coupled advance leaves last_epoch_token NULL (no replay allowed).
    const revAdv = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/devices/${devB.deviceId}/revoke`,
      nowMs: baseNow + 4500,
      body: { newKeyEpoch: 3 },
    });
    expect(revAdv.status).toBe(200);
    const staleReplay = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 4600,
      body: { newKeyEpoch: 2, rotationToken: tokA1 },
    });
    expect(staleReplay.status).toBe(409);
    const afterRevokeNullTok = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/sync/epoch',
      nowMs: baseNow + 4700,
      body: { newKeyEpoch: 3, rotationToken: tokA1 },
    });
    expect(afterRevokeNullTok.status).toBe(409);
  });

  it('L11: rejects unused encDeviceInfoB on claim, leaves DB column NULL, and omits it from status', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const devA = await makeDevice('l11-a');
    const devB = await makeDevice('l11-b');
    const code = generatePairingCode();
    const lookupId = await computePairingLookupId(code);
    const groupId = 'grp-l11-01';

    const initRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId,
        groupId,
        commitA: 'a'.repeat(64),
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(initRes.status).toBe(201);
    const { pairingId } = (await initRes.json()) as { pairingId: string };

    for (const badInfo of ['opaque-encrypted-device-info', '', 'x'.repeat(4097), { name: 'Phone' }, 123]) {
      const claimRes = await signedFetch({
        env,
        device: devB,
        method: 'POST',
        path: '/v1/pair/claim',
        nowMs: baseNow + 100,
        ip: '203.0.113.71',
        body: {
          v: PAIRING_PROTOCOL_VERSION,
          lookupId,
          commitB: 'b'.repeat(64),
          pubSignB: devB.keys.signPublicJwk,
          encDeviceInfoB: badInfo,
        },
      });
      expect(claimRes.status, JSON.stringify(badInfo)).toBe(400);
      expect(((await claimRes.json()) as { error: string }).error).toBe('invalid_device_info');
    }

    // Slot remains waiting after rejected requests
    const rowBefore = harness.raw
      .prepare('SELECT status, enc_device_info FROM pairings WHERE pairing_id = ?')
      .get(pairingId) as { status: string; enc_device_info: string | null };
    expect(rowBefore).toEqual({ status: 'waiting', enc_device_info: null });

    // Omitting encDeviceInfoB (or sending null) succeeds and keeps enc_device_info NULL
    const okClaim = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + 200,
      ip: '203.0.113.72',
      body: {
        v: PAIRING_PROTOCOL_VERSION,
        lookupId,
        commitB: 'b'.repeat(64),
        pubSignB: devB.keys.signPublicJwk,
        encDeviceInfoB: null,
      },
    });
    expect(okClaim.status).toBe(200);

    const rowAfter = harness.raw
      .prepare('SELECT status, enc_device_info FROM pairings WHERE pairing_id = ?')
      .get(pairingId) as { status: string; enc_device_info: string | null };
    expect(rowAfter).toEqual({ status: 'claimed', enc_device_info: null });

    const statusRes = await signedFetch({
      env,
      device: devA,
      method: 'GET',
      path: `/v1/pair/${pairingId}/status`,
      nowMs: baseNow + 300,
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    expect('encDeviceInfoB' in statusJson).toBe(false);
  });

  it('N4: updates devices.key_epoch_hint only when conditional group epoch bump succeeds under concurrent revoke races', async () => {
    const devA = await makeDevice('n4-a');
    const devB = await makeDevice('n4-b');
    const devC = await makeDevice('n4-c');
    const groupId = 'grp-n4-01';
    const syncKey = await generateSyncGroupKey();
    await pairTwoDevices({ env, initiator: devA, joiner: devB, groupId, syncKey, keyEpoch: 1, nowMs: baseNow });
    await pairTwoDevices({ env, initiator: devA, joiner: devC, groupId, syncKey, keyEpoch: 1, nowMs: baseNow + 10_000 });

    // Helper: simulate a rival advancing groups.current_key_epoch from 1 -> 2 right before env.DB.batch()
    const makeRacingEnv = (rivalDeviceId: string, rivalToken: string): Env => {
      let raced = false;
      return {
        ...env,
        DB: {
          ...env.DB,
          prepare: (q) => env.DB.prepare(q),
          exec: (q) => env.DB.exec(q),
          batch: async (stmts) => {
            if (!raced) {
              raced = true;
              harness.raw
                .prepare(
                  'UPDATE groups SET current_key_epoch = 2, updated_at = ?, last_epoch_device_id = ?, last_epoch_token = ? WHERE group_id = ? AND current_key_epoch = 1'
                )
                .run(baseNow + 19_999, rivalDeviceId, rivalToken, groupId);
            }
            return env.DB.batch(stmts);
          },
        },
      };
    };

    // 1. Losing concurrent revoke on unrevoked target B:
    //    B is revoked, groups stays at rival's epoch 2 + rival token, A's key_epoch_hint stays 1, response reports real epoch 2.
    const rivalToken = 'a'.repeat(64);
    const racingEnv = makeRacingEnv(devC.deviceId, rivalToken);
    const loseRevoke = await signedFetch({
      env: racingEnv,
      device: devA,
      method: 'POST',
      path: `/v1/devices/${devB.deviceId}/revoke`,
      nowMs: baseNow + 20_000,
      body: { newKeyEpoch: 2 },
    });
    expect(loseRevoke.status).toBe(200);
    expect(await loseRevoke.json()).toMatchObject({
      revoked: true,
      alreadyRevoked: false,
      targetDeviceId: devB.deviceId,
      currentKeyEpoch: 2,
    });
    expect(
      harness.raw.prepare('SELECT key_epoch_hint FROM devices WHERE device_id = ?').get(devA.deviceId)
    ).toEqual({ key_epoch_hint: 1 });
    expect(
      harness.raw
        .prepare('SELECT current_key_epoch, last_epoch_device_id, last_epoch_token FROM groups WHERE group_id = ?')
        .get(groupId)
    ).toEqual({
      current_key_epoch: 2,
      last_epoch_device_id: devC.deviceId,
      last_epoch_token: rivalToken,
    });
    expect(
      harness.raw.prepare('SELECT revoked_at FROM devices WHERE device_id = ?').get(devB.deviceId)
    ).toEqual({ revoked_at: baseNow + 20_000 });

    // 2. Losing concurrent revoke on already-revoked target B with newKeyEpoch: 3 (rival bumps 2 -> 3 first):
    //    A's key_epoch_hint stays 1, rival's epoch 3 metadata stays intact, response returns 3.
    const rivalToken3 = 'b'.repeat(64);
    const racingAlreadyEnv: Env = {
      ...env,
      DB: {
        ...env.DB,
        prepare: (q) => env.DB.prepare(q),
        exec: (q) => env.DB.exec(q),
        batch: async (stmts) => {
          harness.raw
            .prepare(
              'UPDATE groups SET current_key_epoch = 3, updated_at = ?, last_epoch_device_id = ?, last_epoch_token = ? WHERE group_id = ? AND current_key_epoch = 2'
            )
            .run(baseNow + 29_999, devC.deviceId, rivalToken3, groupId);
          return env.DB.batch(stmts);
        },
      },
    };
    const loseAlready = await signedFetch({
      env: racingAlreadyEnv,
      device: devA,
      method: 'POST',
      path: `/v1/devices/${devB.deviceId}/revoke`,
      nowMs: baseNow + 30_000,
      body: { newKeyEpoch: 3 },
    });
    expect(loseAlready.status).toBe(200);
    expect(await loseAlready.json()).toMatchObject({
      revoked: true,
      alreadyRevoked: true,
      targetDeviceId: devB.deviceId,
      currentKeyEpoch: 3,
    });
    expect(
      harness.raw.prepare('SELECT key_epoch_hint FROM devices WHERE device_id = ?').get(devA.deviceId)
    ).toEqual({ key_epoch_hint: 1 });
    expect(
      harness.raw
        .prepare('SELECT current_key_epoch, last_epoch_device_id, last_epoch_token FROM groups WHERE group_id = ?')
        .get(groupId)
    ).toEqual({
      current_key_epoch: 3,
      last_epoch_device_id: devC.deviceId,
      last_epoch_token: rivalToken3,
    });

    // 3. Winning revoke with newKeyEpoch: 4 updates both groups.current_key_epoch and caller key_epoch_hint atomically
    const winAlready = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/devices/${devB.deviceId}/revoke`,
      nowMs: baseNow + 40_000,
      body: { newKeyEpoch: 4 },
    });
    expect(winAlready.status).toBe(200);
    expect(await winAlready.json()).toMatchObject({
      revoked: true,
      alreadyRevoked: true,
      currentKeyEpoch: 4,
    });
    expect(
      harness.raw.prepare('SELECT key_epoch_hint FROM devices WHERE device_id = ?').get(devA.deviceId)
    ).toEqual({ key_epoch_hint: 4 });
    expect(
      harness.raw
        .prepare('SELECT current_key_epoch, last_epoch_device_id, last_epoch_token FROM groups WHERE group_id = ?')
        .get(groupId)
    ).toEqual({
      current_key_epoch: 4,
      last_epoch_device_id: devA.deviceId,
      last_epoch_token: null,
    });

    // 4. Winning self-revoke with newKeyEpoch: 5 bumps group epoch to 5 without bumping the revoked caller's hint
    const selfRevoke = await signedFetch({
      env,
      device: devC,
      method: 'POST',
      path: `/v1/devices/${devC.deviceId}/revoke`,
      nowMs: baseNow + 50_000,
      body: { newKeyEpoch: 5 },
    });
    expect(selfRevoke.status).toBe(200);
    expect(await selfRevoke.json()).toMatchObject({
      revoked: true,
      alreadyRevoked: false,
      currentKeyEpoch: 5,
    });
    expect(
      harness.raw.prepare('SELECT current_key_epoch FROM groups WHERE group_id = ?').get(groupId)
    ).toEqual({ current_key_epoch: 5 });
    expect(
      harness.raw.prepare('SELECT key_epoch_hint, revoked_at FROM devices WHERE device_id = ?').get(devC.deviceId)
    ).toEqual({ key_epoch_hint: 1, revoked_at: baseNow + 50_000 });
  });

  it('N4: successful unrevoked-device revocation advances group epoch and caller key_epoch_hint atomically', async () => {
    const devA = await makeDevice('n4-win-a');
    const devB = await makeDevice('n4-win-b');
    const groupId = 'grp-n4-win-01';
    const syncKey = await generateSyncGroupKey();
    await pairTwoDevices({ env, initiator: devA, joiner: devB, groupId, syncKey, keyEpoch: 1, nowMs: baseNow });

    const revokeRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: `/v1/devices/${devB.deviceId}/revoke`,
      nowMs: baseNow + 15_000,
      body: { newKeyEpoch: 2 },
    });
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toMatchObject({
      revoked: true,
      alreadyRevoked: false,
      targetDeviceId: devB.deviceId,
      revokedAt: baseNow + 15_000,
      currentKeyEpoch: 2,
    });
    expect(
      harness.raw
        .prepare('SELECT current_key_epoch, last_epoch_device_id, last_epoch_token FROM groups WHERE group_id = ?')
        .get(groupId)
    ).toEqual({
      current_key_epoch: 2,
      last_epoch_device_id: devA.deviceId,
      last_epoch_token: null,
    });
    expect(
      harness.raw.prepare('SELECT key_epoch_hint, revoked_at FROM devices WHERE device_id = ?').get(devA.deviceId)
    ).toEqual({ key_epoch_hint: 2, revoked_at: null });
    expect(
      harness.raw.prepare('SELECT key_epoch_hint, revoked_at FROM devices WHERE device_id = ?').get(devB.deviceId)
    ).toEqual({ key_epoch_hint: 1, revoked_at: baseNow + 15_000 });
  });
});
