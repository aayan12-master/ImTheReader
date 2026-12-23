import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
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
  type DeviceIdentityKeys,
} from '../../src/sync/crypto.ts';
import type {
  EncryptedSyncPacket,
  SyncOperationPayload,
  WrappedKeyBundle,
} from '../../src/types/sync.ts';
import { runCleanup } from '../src/cleanup.ts';
import {
  MAX_GROUP_MAILBOX_BYTES,
  MAX_PACKET_CIPHERTEXT_BYTES,
  PACKET_RETENTION_TTL_MS,
  PAIR_CODE_TTL_MS,
  REQUEST_CLOCK_SKEW_MS,
  type Env,
} from '../src/env.ts';
import { handleRelayRequest } from '../src/index.ts';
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
}): Promise<{ pairingId: string; code: string; joinerSyncKey: CryptoKey; sasA: string; sasB: string }> {
  const code = generatePairingCode();
  const lookupId = await computePairingLookupId(code);
  const ephA = await generateEphemeralEcdhKeyPair();

  const initRes = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'POST',
    path: '/v1/pair/init',
    nowMs: params.nowMs,
    ip: params.ipInit ?? '203.0.113.1',
    body: {
      lookupId,
      groupId: params.groupId,
      ePubA: ephA.publicJwk,
      pubSignA: params.initiator.keys.signPublicJwk,
    },
  });
  expect(initRes.status).toBe(201);
  const initJson = (await initRes.json()) as { pairingId: string; expiresAt: number };

  const ephB = await generateEphemeralEcdhKeyPair();
  const claimRes = await signedFetch({
    env: params.env,
    device: params.joiner,
    method: 'POST',
    path: '/v1/pair/claim',
    nowMs: params.nowMs + 1000,
    ip: params.ipClaim ?? '203.0.113.2',
    body: {
      lookupId,
      ePubB: ephB.publicJwk,
      pubSignB: params.joiner.keys.signPublicJwk,
      encDeviceInfoB: 'opaque-encrypted-device-info',
    },
  });
  expect(claimRes.status).toBe(200);
  const claimJson = (await claimRes.json()) as {
    pairingId: string;
    ePubA: JsonWebKey;
    pubSignA: JsonWebKey;
  };
  expect(claimJson.pairingId).toBe(initJson.pairingId);

  const statusRes = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'GET',
    path: `/v1/pair/${initJson.pairingId}/status`,
    nowMs: params.nowMs + 2000,
  });
  expect(statusRes.status).toBe(200);
  const statusJson = (await statusRes.json()) as {
    status: string;
    claimerDeviceId: string;
    ePubB: JsonWebKey;
    pubSignB: JsonWebKey;
  };
  expect(statusJson.status).toBe('claimed');
  expect(statusJson.claimerDeviceId).toBe(params.joiner.deviceId);

  // Both devices derive identical 6-digit SAS + wrap key
  const sasA = await derivePairingSasCode({
    ephemeralPrivateKey: ephA.privateKey,
    peerEphemeralPubJwk: statusJson.ePubB,
    initiatorPubJwk: ephA.publicJwk,
    claimerPubJwk: statusJson.ePubB,
  });
  const sasB = await derivePairingSasCode({
    ephemeralPrivateKey: ephB.privateKey,
    peerEphemeralPubJwk: claimJson.ePubA,
    initiatorPubJwk: claimJson.ePubA,
    claimerPubJwk: ephB.publicJwk,
  });
  expect(sasA).toBe(sasB);
  expect(sasA).toMatch(/^\d{6}$/);

  const wrapKeyA = await derivePairingWrapKey({
    ephemeralPrivateKey: ephA.privateKey,
    peerEphemeralPubJwk: statusJson.ePubB,
    rawCode: code,
    lookupId,
  });
  const wrapKeyB = await derivePairingWrapKey({
    ephemeralPrivateKey: ephB.privateKey,
    peerEphemeralPubJwk: claimJson.ePubA,
    rawCode: code,
    lookupId,
  });

  const wrappedBundle = await wrapSyncKeyWithKey({
    syncKey: params.syncKey,
    wrapKey: wrapKeyA,
    purpose: 'pair_wrap',
    contextId: initJson.pairingId,
    fromDeviceId: params.initiator.deviceId,
    toDeviceId: params.joiner.deviceId,
    keyEpoch: params.keyEpoch,
  });

  const rosterSig = await signSyncRequest({
    privateKey: params.initiator.keys.signPrivateKey,
    method: 'POST',
    path: `/roster/${params.groupId}`,
    bodyText: JSON.stringify([params.initiator.deviceId, params.joiner.deviceId]),
    timestampMs: params.nowMs + 3000,
    nonce: `roster-${crypto.randomUUID()}`,
  });

  // Device B polling before approval sees pending
  const pendingRes = await signedFetch({
    env: params.env,
    device: params.joiner,
    method: 'GET',
    path: `/v1/pair/${initJson.pairingId}/result`,
    nowMs: params.nowMs + 2500,
  });
  expect(pendingRes.status).toBe(200);
  expect(((await pendingRes.json()) as { status: string }).status).toBe('pending');

  const approveRes = await signedFetch({
    env: params.env,
    device: params.initiator,
    method: 'POST',
    path: `/v1/pair/${initJson.pairingId}/approve`,
    nowMs: params.nowMs + 3000,
    body: {
      claimerDeviceId: params.joiner.deviceId,
      claimerPubSignJwk: statusJson.pubSignB,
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
    status: string;
    groupId: string;
    wrappedBundle: WrappedKeyBundle;
    keyEpoch: number;
  };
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
  });

  return { pairingId: initJson.pairingId, code, joinerSyncKey, sasA, sasB };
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
    expect(await health.json()).toEqual({ ok: true, apiVersion: 1 });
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

    // Production without RATE_LIMIT_SALT must fail closed
    const devA = await makeDevice('a');
    const noSaltEnv: Env = { ...env, RATE_LIMIT_SALT: '' };
    const noSaltRes = await signedFetch({
      env: noSaltEnv,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId: 'grp-nosalt-01',
        ePubA: (await generateEphemeralEcdhKeyPair()).publicJwk,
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

    // Private key scalar `d` must be rejected
    const badJwkRes = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        ePubA: { ...ephA.publicJwk, d: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
        pubSignA: devA.keys.signPublicJwk,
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
        lookupId: lookup1,
        groupId,
        ePubA: ephA.publicJwk,
        pubSignA: devA.keys.signPublicJwk,
      },
    });
    expect(init1.status).toBe(201);
    const { pairingId: p1 } = (await init1.json()) as { pairingId: string };

    // Expired claim (> 5 min) -> 410
    const ephB = await generateEphemeralEcdhKeyPair();
    const expiredClaim = await signedFetch({
      env,
      device: devB,
      method: 'POST',
      path: '/v1/pair/claim',
      nowMs: baseNow + PAIR_CODE_TTL_MS + 1,
      ip: '203.0.113.50',
      body: {
        lookupId: lookup1,
        ePubB: ephB.publicJwk,
        pubSignB: devB.keys.signPublicJwk,
      },
    });
    expect(expiredClaim.status).toBe(410);

    // Reuse / lockout test: init code2, claim once with B, then C tries repeatedly -> 409 then 429
    const code2 = generatePairingCode();
    const lookup2 = await computePairingLookupId(code2);
    const init2 = await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 1000,
      body: { lookupId: lookup2, groupId, ePubA: ephA.publicJwk },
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
      body: { lookupId: lookup2, ePubB: ephB.publicJwk, pubSignB: devB.keys.signPublicJwk },
    });
    expect(firstClaim.status).toBe(200);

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
        claimerDeviceId: devB.deviceId,
        claimerPubSignJwk: devC.keys.signPublicJwk, // wrong key!
        wrappedBundle: dummyWrap,
        rosterSig: dummySig,
      },
    });
    expect(badApprove.status).toBe(409);

    // Repeated duplicate claims hit 409 then 429 pairing_locked at attempt 5
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await signedFetch({
        env,
        device: devC,
        method: 'POST',
        path: '/v1/pair/claim',
        nowMs: baseNow + 3000 + i,
        ip: `203.0.113.${70 + i}`,
        body: { lookupId: lookup2, ePubB: ephB.publicJwk, pubSignB: devC.keys.signPublicJwk },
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
          lookupId: await computePairingLookupId(generatePairingCode()),
          ePubB: ephB.publicJwk,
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
        lookupId: await computePairingLookupId(generatePairingCode()),
        ePubB: ephB.publicJwk,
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
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        ePubA: ephB.publicJwk,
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
    const ephA = await generateEphemeralEcdhKeyPair();

    await signedFetch({
      env,
      device: devA,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow,
      body: {
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        ePubA: ephA.publicJwk,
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
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        ePubA: (await generateEphemeralEcdhKeyPair()).publicJwk,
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
    expect(await okEpoch.json()).toEqual({ groupId, currentKeyEpoch: 2 });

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
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId,
        ePubA: (await generateEphemeralEcdhKeyPair()).publicJwk,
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
    const g2Eph = await generateEphemeralEcdhKeyPair();
    const g2Init = await signedFetch({
      env,
      device: devA2,
      method: 'POST',
      path: '/v1/pair/init',
      nowMs: baseNow + 1000,
      body: {
        lookupId: g2Lookup,
        groupId: group2,
        ePubA: g2Eph.publicJwk,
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
    const attEph = await generateEphemeralEcdhKeyPair();
    for (let i = 0; i < 5; i++) {
      const bodyStr = JSON.stringify({
        lookupId: g2Lookup,
        ePubB: attEph.publicJwk,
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
        lookupId: g2Lookup,
        ePubB: attEph.publicJwk,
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
          lookupId: await computePairingLookupId(generatePairingCode()),
          groupId: group2,
          ePubA: g2Eph.publicJwk,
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
        lookupId: await computePairingLookupId(generatePairingCode()),
        groupId: group2,
        ePubA: g2Eph.publicJwk,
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
});
