import {
  MAX_CONTROL_BODY_BYTES,
  MAX_DEVICES_PER_GROUP,
  PAIR_CLAIM_IP_LIMIT,
  PAIR_INIT_IP_LIMIT,
  PAIR_MAX_ACTIVE_PER_GROUP,
  PAIR_MAX_ATTEMPTS,
  PAIRING_PROTOCOL_VERSION,
  type Env,
} from '../env.ts';
import {
  authenticateMemberDevice,
  authenticateSelfSignedRequest,
  derivePairingStorageLookupId,
  enforceDistributedIpRateLimit,
  enforceEdgeRateLimit,
  extractAuthHeaders,
} from '../auth.ts';
import {
  canonicalizeJwk,
  canonicalizePairingCommitA,
  canonicalizePairingCommitB,
  canonicalizePairingRevealAMessage,
  canonicalizePairingTranscript,
  sha256Hex,
  timingSafeEqualStrings,
  validatePublicP256Jwk,
  verifyCanonicalSignature,
  type PublicP256Jwk,
} from '../crypto.ts';
import {
  ApiError,
  assertJsonContentType,
  jsonResponse,
  parseJsonObject,
  readBodyTextWithLimit,
} from '../http.ts';
import {
  assertLookupId,
  assertPairingNonce,
  assertSafeId,
  assertSha256Hex,
  clampPairTtlMs,
  validateEncDeviceInfo,
  validateRosterSig,
  validateWrappedBundleJson,
} from '../validation.ts';

interface PairingRow {
  pairing_id: string;
  lookup_id: string;
  group_id: string;
  initiator_device_id: string;
  initiator_e_pub_jwk: string;
  initiator_pub_sign_jwk: string;
  status: 'waiting' | 'claimed' | 'approved';
  attempts: number;
  claimer_device_id: string | null;
  claimer_e_pub_jwk: string | null;
  claimer_pub_sign_jwk: string | null;
  enc_device_info: string | null;
  wrapped_bundle_json: string | null;
  roster_sig: string | null;
  created_at: number;
  expires_at: number;
}

interface StoredRevealA {
  v: 2;
  ePubA: PublicP256Jwk;
  idEcdhPubA: PublicP256Jwk;
  nonceA: string;
  sigA: string;
}

interface StoredRevealB {
  v: 2;
  ePubB: PublicP256Jwk;
  idEcdhPubB: PublicP256Jwk;
  nonceB: string;
  sigB: string;
}

interface StoredInitiatorSlotV2 {
  v: 2;
  commitA: string;
  revealA?: StoredRevealA;
}

interface StoredClaimerSlotV2 {
  v: 2;
  commitB: string;
  revealB?: StoredRevealB;
}

function parseInitiatorSlotV2(raw: string): StoredInitiatorSlotV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(409, 'pairing_incompatible', 'Legacy pairing session cannot be used with protocol v2.');
  }
  const obj = parsed as Partial<StoredInitiatorSlotV2> | null;
  if (!obj || obj.v !== PAIRING_PROTOCOL_VERSION || typeof obj.commitA !== 'string') {
    throw new ApiError(409, 'pairing_incompatible', 'Legacy pairing session cannot be used with protocol v2.');
  }
  return obj as StoredInitiatorSlotV2;
}

function parseClaimerSlotV2(raw: string): StoredClaimerSlotV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(409, 'pairing_incompatible', 'Legacy pairing session cannot be used with protocol v2.');
  }
  const obj = parsed as Partial<StoredClaimerSlotV2> | null;
  if (!obj || obj.v !== PAIRING_PROTOCOL_VERSION || typeof obj.commitB !== 'string') {
    throw new ApiError(409, 'pairing_incompatible', 'Legacy pairing session cannot be used with protocol v2.');
  }
  return obj as StoredClaimerSlotV2;
}

function assertPairingVersionV2(value: unknown): void {
  if (value !== PAIRING_PROTOCOL_VERSION) {
    throw new ApiError(
      400,
      'unsupported_pairing_version',
      'Pairing protocol v2 (commit-before-reveal) is required.'
    );
  }
}

async function incrementClaimAttemptsByLookup(
  env: Env,
  storageLookupId: string,
  nowMs: number
): Promise<void> {
  await env.DB.prepare(
    'UPDATE pairings SET attempts = attempts + 1 WHERE lookup_id = ? AND expires_at > ?'
  )
    .bind(storageLookupId, nowMs)
    .run();
}

export async function handlePairInit(
  request: Request,
  env: Env,
  pathname: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'pair');
  assertJsonContentType(request);
  const rawBody = await readBodyTextWithLimit(request, MAX_CONTROL_BODY_BYTES);
  const body = parseJsonObject(rawBody);

  assertPairingVersionV2(body.v);
  const clientLookupId = assertLookupId(body.lookupId);
  const storageLookupId = await derivePairingStorageLookupId(clientLookupId, env);
  const groupId = assertSafeId(body.groupId, 'groupId');
  const commitA = assertSha256Hex(body.commitA, 'commitA');
  const ttlMs = clampPairTtlMs(body.ttlMs);
  const expiresAt = nowMs + ttlMs;
  const pairingId = `pair-${crypto.randomUUID()}`;
  const initSlotJson = JSON.stringify({
    v: PAIRING_PROTOCOL_VERSION,
    commitA,
  } satisfies StoredInitiatorSlotV2);

  const existingGroup = await env.DB.prepare(
    'SELECT group_id, current_key_epoch FROM groups WHERE group_id = ?'
  )
    .bind(groupId)
    .first<{ group_id: string; current_key_epoch: number }>();

  if (existingGroup) {
    const authDevice = await authenticateMemberDevice({
      request,
      env,
      pathname,
      rawBody,
      nowMs,
    });
    if (authDevice.groupId !== groupId) {
      throw new ApiError(403, 'group_mismatch', 'Device does not belong to this sync group.');
    }

    let pubSignToStore = authDevice.pubSignJwk;
    if (body.pubSignA !== undefined) {
      const provided = await validatePublicP256Jwk(body.pubSignA, 'sign', 'pubSignA');
      if (!timingSafeEqualStrings(canonicalizeJwk(provided), canonicalizeJwk(authDevice.pubSignJwk))) {
        throw new ApiError(403, 'key_mismatch', 'pubSignA does not match registered device key.');
      }
      pubSignToStore = provided;
    }

    // Cross-PoP rate limit for existing-group pairing creation (M5)
    await enforceDistributedIpRateLimit({
      request,
      env,
      bucket: 'pair_init_existing',
      limit: PAIR_INIT_IP_LIMIT * 2,
      nowMs,
    });

    // Atomic device-cap AND active-pairing-slot enforcement in a single INSERT (F5)
    let insertRes;
    try {
      insertRes = await env.DB.prepare(
        `INSERT INTO pairings (
          pairing_id, lookup_id, group_id, initiator_device_id,
          initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts,
          created_at, expires_at
        )
        SELECT ?, ?, ?, ?, ?, ?, 'waiting', 0, ?, ?
        WHERE (
          SELECT COUNT(*) FROM devices
          WHERE group_id = ? AND revoked_at IS NULL
        ) < ?
        AND (
          SELECT COUNT(*) FROM pairings
          WHERE group_id = ? AND status IN ('waiting', 'claimed') AND expires_at > ?
        ) < ?`
      )
        .bind(
          pairingId,
          storageLookupId,
          groupId,
          authDevice.deviceId,
          initSlotJson,
          JSON.stringify(pubSignToStore),
          nowMs,
          expiresAt,
          groupId,
          MAX_DEVICES_PER_GROUP,
          groupId,
          nowMs,
          PAIR_MAX_ACTIVE_PER_GROUP
        )
        .run();
    } catch {
      throw new ApiError(409, 'pairing_conflict', 'Pairing slot collision — generate a new code.');
    }

    if ((insertRes.meta.changes ?? 0) !== 1) {
      const activeDeviceCount = await env.DB.prepare(
        'SELECT COUNT(*) AS cnt FROM devices WHERE group_id = ? AND revoked_at IS NULL'
      )
        .bind(groupId)
        .first<{ cnt: number }>();

      if ((activeDeviceCount?.cnt ?? 0) >= MAX_DEVICES_PER_GROUP) {
        throw new ApiError(
          409,
          'max_devices_reached',
          `This sync group has reached the maximum of ${MAX_DEVICES_PER_GROUP} active devices.`
        );
      }

      throw new ApiError(
        429,
        'too_many_active_pairings',
        'Too many active pairing codes for this group. Cancel one or wait for expiry.'
      );
    }

    return jsonResponse(
      {
        v: PAIRING_PROTOCOL_VERSION,
        pairingId,
        groupId,
        expiresAt,
        status: 'waiting',
        currentKeyEpoch: existingGroup.current_key_epoch,
      },
      201,
      corsOrigin,
      isHttps
    );
  }

  // First-time group bootstrap: enforce strict IP bucket + self-signed key possession.
  await enforceDistributedIpRateLimit({
    request,
    env,
    bucket: 'pair_init_new',
    limit: PAIR_INIT_IP_LIMIT,
    nowMs,
  });

  const pubSignA = await validatePublicP256Jwk(body.pubSignA, 'sign', 'pubSignA');
  const headers = extractAuthHeaders(request, nowMs);

  const existingDevice = await env.DB.prepare(
    'SELECT device_id FROM devices WHERE device_id = ?'
  )
    .bind(headers.deviceId)
    .first<{ device_id: string }>();

  if (existingDevice) {
    throw new ApiError(409, 'device_already_exists', 'Device ID is already registered in another group.');
  }

  await authenticateSelfSignedRequest({
    request,
    env,
    pathname,
    rawBody,
    publicJwk: pubSignA,
    nonceNamespace: 'init',
    nowMs,
  });

  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO groups (group_id, current_key_epoch, created_at, updated_at) VALUES (?, 1, ?, ?)'
      ).bind(groupId, nowMs, nowMs),
      env.DB.prepare(
        `INSERT INTO devices (
          device_id, group_id, pub_sign_jwk, key_epoch_hint, created_at, last_seen_at
        ) VALUES (?, ?, ?, 1, ?, ?)`
      ).bind(headers.deviceId, groupId, JSON.stringify(pubSignA), nowMs, nowMs),
      env.DB.prepare(
        `INSERT INTO pairings (
          pairing_id, lookup_id, group_id, initiator_device_id,
          initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts,
          created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'waiting', 0, ?, ?)`
      ).bind(
        pairingId,
        storageLookupId,
        groupId,
        headers.deviceId,
        initSlotJson,
        JSON.stringify(pubSignA),
        nowMs,
        expiresAt
      ),
    ]);
  } catch {
    throw new ApiError(
      409,
      'pairing_conflict',
      'Unable to create pairing slot due to a group, device, or code collision.'
    );
  }

  return jsonResponse(
    {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId,
      groupId,
      expiresAt,
      status: 'waiting',
      currentKeyEpoch: 1,
    },
    201,
    corsOrigin,
    isHttps
  );
}

export async function handlePairClaim(
  request: Request,
  env: Env,
  pathname: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'pair');
  await enforceDistributedIpRateLimit({
    request,
    env,
    bucket: 'pair_claim',
    limit: PAIR_CLAIM_IP_LIMIT,
    nowMs,
  });

  assertJsonContentType(request);
  const rawBody = await readBodyTextWithLimit(request, MAX_CONTROL_BODY_BYTES);
  const body = parseJsonObject(rawBody);

  assertPairingVersionV2(body.v);
  const clientLookupId = assertLookupId(body.lookupId);
  const storageLookupId = await derivePairingStorageLookupId(clientLookupId, env);
  const commitB = assertSha256Hex(body.commitB, 'commitB');
  const pubSignB = await validatePublicP256Jwk(body.pubSignB, 'sign', 'pubSignB');
  const encDeviceInfoB = validateEncDeviceInfo(body.encDeviceInfoB);
  const claimSlotJson = JSON.stringify({
    v: PAIRING_PROTOCOL_VERSION,
    commitB,
  } satisfies StoredClaimerSlotV2);

  const authHeaders = await authenticateSelfSignedRequest({
    request,
    env,
    pathname,
    rawBody,
    publicJwk: pubSignB,
    nonceNamespace: 'claim',
    nowMs,
    onInvalidSignature: async () => {
      await incrementClaimAttemptsByLookup(env, storageLookupId, nowMs);
    },
  });

  const existingDevice = await env.DB.prepare(
    'SELECT device_id FROM devices WHERE device_id = ?'
  )
    .bind(authHeaders.deviceId)
    .first<{ device_id: string }>();

  if (existingDevice) {
    throw new ApiError(
      409,
      'device_already_exists',
      'Claiming device ID is already registered.'
    );
  }

  // Validate legacy v1 slot incompatibility BEFORE mutating status to 'claimed' (F12).
  const preCheck = await env.DB.prepare(
    `SELECT initiator_e_pub_jwk, status, expires_at, attempts
     FROM pairings WHERE lookup_id = ?`
  )
    .bind(storageLookupId)
    .first<{
      initiator_e_pub_jwk: string;
      status: string;
      expires_at: number;
      attempts: number;
    }>();

  if (preCheck && preCheck.status === 'waiting' && preCheck.expires_at > nowMs && preCheck.attempts < PAIR_MAX_ATTEMPTS) {
    parseInitiatorSlotV2(preCheck.initiator_e_pub_jwk);
  }

  // Atomic single-claim transition: both commitA and commitB are now locked before any ephemeral key reveal.
  // Re-binds initiator_e_pub_jwk when preCheck succeeded so a concurrent swap cannot mutate an incompatible row.
  const claimed = await env.DB.prepare(
    `UPDATE pairings
     SET status = 'claimed',
         attempts = attempts + 1,
         claimer_device_id = ?,
         claimer_e_pub_jwk = ?,
         claimer_pub_sign_jwk = ?,
         enc_device_info = ?
     WHERE lookup_id = ?
       AND status = 'waiting'
       AND expires_at > ?
       AND attempts < ?
       AND (? IS NULL OR initiator_e_pub_jwk = ?)
     RETURNING pairing_id, group_id, initiator_device_id, initiator_e_pub_jwk, initiator_pub_sign_jwk, expires_at`
  )
    .bind(
      authHeaders.deviceId,
      claimSlotJson,
      JSON.stringify(pubSignB),
      encDeviceInfoB,
      storageLookupId,
      nowMs,
      PAIR_MAX_ATTEMPTS,
      preCheck ? preCheck.initiator_e_pub_jwk : null,
      preCheck ? preCheck.initiator_e_pub_jwk : null
    )
    .first<{
      pairing_id: string;
      group_id: string;
      initiator_device_id: string;
      initiator_e_pub_jwk: string;
      initiator_pub_sign_jwk: string;
      expires_at: number;
    }>();

  if (!claimed) {
    const existing = await env.DB.prepare(
      'SELECT status, attempts, expires_at FROM pairings WHERE lookup_id = ?'
    )
      .bind(storageLookupId)
      .first<{ status: string; attempts: number; expires_at: number }>();

    if (!existing) {
      throw new ApiError(404, 'pairing_not_found', 'Pairing code was not found.');
    }
    if (existing.expires_at <= nowMs) {
      await env.DB.prepare('DELETE FROM pairings WHERE lookup_id = ?').bind(storageLookupId).run();
      throw new ApiError(410, 'pairing_expired', 'Pairing code has expired.');
    }
    await incrementClaimAttemptsByLookup(env, storageLookupId, nowMs);
    if (existing.attempts + 1 >= PAIR_MAX_ATTEMPTS) {
      throw new ApiError(
        429,
        'pairing_locked',
        'Pairing code locked after too many attempts. Generate a new code.'
      );
    }
    throw new ApiError(
      409,
      'pairing_already_used',
      'This pairing code has already been used.'
    );
  }

  const initSlot = parseInitiatorSlotV2(claimed.initiator_e_pub_jwk);

  return jsonResponse(
    {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId: claimed.pairing_id,
      groupId: claimed.group_id,
      initiatorDeviceId: claimed.initiator_device_id,
      commitA: initSlot.commitA,
      pubSignA: JSON.parse(claimed.initiator_pub_sign_jwk) as PublicP256Jwk,
      expiresAt: claimed.expires_at,
    },
    200,
    corsOrigin,
    isHttps
  );
}

export async function handlePairStatus(
  request: Request,
  env: Env,
  pathname: string,
  pairingId: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'sync');
  const authDevice = await authenticateMemberDevice({
    request,
    env,
    pathname,
    rawBody: '',
    nowMs,
  });

  const row = await env.DB.prepare('SELECT * FROM pairings WHERE pairing_id = ?')
    .bind(pairingId)
    .first<PairingRow>();

  if (!row || row.group_id !== authDevice.groupId || row.initiator_device_id !== authDevice.deviceId) {
    throw new ApiError(404, 'pairing_not_found', 'Pairing session not found.');
  }

  if (row.expires_at <= nowMs) {
    return jsonResponse(
      {
        v: PAIRING_PROTOCOL_VERSION,
        pairingId: row.pairing_id,
        status: 'expired',
        expiresAt: row.expires_at,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  if (row.status === 'waiting') {
    return jsonResponse(
      {
        v: PAIRING_PROTOCOL_VERSION,
        pairingId: row.pairing_id,
        status: 'waiting',
        expiresAt: row.expires_at,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  const initSlot = parseInitiatorSlotV2(row.initiator_e_pub_jwk);
  const claimSlot = row.claimer_e_pub_jwk ? parseClaimerSlotV2(row.claimer_e_pub_jwk) : null;

  return jsonResponse(
    {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId: row.pairing_id,
      status: row.status,
      expiresAt: row.expires_at,
      claimerDeviceId: row.claimer_device_id,
      pubSignB: row.claimer_pub_sign_jwk
        ? (JSON.parse(row.claimer_pub_sign_jwk) as PublicP256Jwk)
        : null,
      commitB: claimSlot?.commitB ?? null,
      revealA: initSlot.revealA ?? null,
      revealB: claimSlot?.revealB ?? null,
      encDeviceInfoB: row.enc_device_info,
    },
    200,
    corsOrigin,
    isHttps
  );
}

/**
 * Strict commit-before-reveal endpoint:
 * - Initiator reveals (ePubA, nonceA, sigA) once `status === 'claimed'` (after commitB is locked).
 * - Claimer reveals (ePubB, nonceB, sigB) only after revealA is stored.
 * Optimistic CAS ensures neither commitment nor reveal can be substituted or replayed.
 */
export async function handlePairReveal(
  request: Request,
  env: Env,
  pathname: string,
  pairingId: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'pair');
  assertJsonContentType(request);
  const rawBody = await readBodyTextWithLimit(request, MAX_CONTROL_BODY_BYTES);
  const body = parseJsonObject(rawBody);

  assertPairingVersionV2(body.v);
  const role = body.role;
  if (role !== 'initiator' && role !== 'claimer') {
    throw new ApiError(400, 'invalid_role', 'role must be "initiator" or "claimer".');
  }

  const row = await env.DB.prepare('SELECT * FROM pairings WHERE pairing_id = ?')
    .bind(pairingId)
    .first<PairingRow>();

  if (!row) {
    throw new ApiError(404, 'pairing_not_found', 'Pairing session not found.');
  }
  if (row.expires_at <= nowMs) {
    await env.DB.prepare('DELETE FROM pairings WHERE pairing_id = ?').bind(pairingId).run();
    throw new ApiError(410, 'pairing_expired', 'Pairing session has expired.');
  }
  if (row.status !== 'claimed' || !row.claimer_device_id || !row.claimer_pub_sign_jwk || !row.claimer_e_pub_jwk) {
    throw new ApiError(409, 'pairing_not_ready', 'Pairing session is not ready for reveal.');
  }

  const initSlot = parseInitiatorSlotV2(row.initiator_e_pub_jwk);
  const claimSlot = parseClaimerSlotV2(row.claimer_e_pub_jwk);
  const pubSignA = await validatePublicP256Jwk(
    JSON.parse(row.initiator_pub_sign_jwk) as unknown,
    'sign',
    'stored pubSignA'
  );
  const pubSignB = await validatePublicP256Jwk(
    JSON.parse(row.claimer_pub_sign_jwk) as unknown,
    'sign',
    'stored pubSignB'
  );

  if (role === 'initiator') {
    const authDevice = await authenticateMemberDevice({
      request,
      env,
      pathname,
      rawBody,
      nowMs,
    });
    if (authDevice.groupId !== row.group_id || authDevice.deviceId !== row.initiator_device_id) {
      throw new ApiError(404, 'pairing_not_found', 'Pairing session not found.');
    }
    if (initSlot.revealA) {
      throw new ApiError(409, 'reveal_already_submitted', 'Initiator reveal was already submitted.');
    }

    const ePubA = await validatePublicP256Jwk(body.ePubA, 'ecdh', 'ePubA');
    const idEcdhPubA = await validatePublicP256Jwk(body.idEcdhPubA, 'ecdh', 'idEcdhPubA');
    if (timingSafeEqualStrings(canonicalizeJwk(idEcdhPubA), canonicalizeJwk(ePubA))) {
      throw new ApiError(
        400,
        'invalid_jwk',
        'idEcdhPubA must be distinct from the ephemeral pairing key ePubA.'
      );
    }
    const nonceA = assertPairingNonce(body.nonceA, 'nonceA');
    const computedCommitA = await sha256Hex(
      canonicalizePairingCommitA({
        groupId: row.group_id,
        initiatorDeviceId: row.initiator_device_id,
        pubSignA,
        idEcdhPubA,
        ePubA,
        nonceA,
      })
    );
    if (!timingSafeEqualStrings(computedCommitA, initSlot.commitA)) {
      throw new ApiError(400, 'commitment_mismatch', 'Initiator reveal does not match commitA.');
    }

    const revealMsg = canonicalizePairingRevealAMessage({
      pairingId: row.pairing_id,
      groupId: row.group_id,
      initiatorDeviceId: row.initiator_device_id,
      claimerDeviceId: row.claimer_device_id,
      pubSignA,
      pubSignB,
      idEcdhPubA,
      commitA: initSlot.commitA,
      commitB: claimSlot.commitB,
      ePubA,
      nonceA,
    });
    const sigOk = await verifyCanonicalSignature({
      publicJwk: pubSignA,
      signatureBase64: body.sigA,
      message: revealMsg,
    });
    if (!sigOk) {
      throw new ApiError(401, 'invalid_signature', 'Initiator reveal signature verification failed.');
    }

    const nextSlotJson = JSON.stringify({
      v: PAIRING_PROTOCOL_VERSION,
      commitA: initSlot.commitA,
      revealA: {
        v: PAIRING_PROTOCOL_VERSION,
        ePubA,
        idEcdhPubA,
        nonceA,
        sigA: String(body.sigA),
      },
    } satisfies StoredInitiatorSlotV2);

    const updated = await env.DB.prepare(
      `UPDATE pairings
       SET initiator_e_pub_jwk = ?
       WHERE pairing_id = ?
         AND status = 'claimed'
         AND expires_at > ?
         AND initiator_e_pub_jwk = ?`
    )
      .bind(nextSlotJson, pairingId, nowMs, row.initiator_e_pub_jwk)
      .run();

    if (updated.meta.changes !== 1) {
      throw new ApiError(409, 'reveal_conflict', 'Initiator reveal conflicted with another request.');
    }

    return jsonResponse(
      { v: PAIRING_PROTOCOL_VERSION, pairingId, role: 'initiator', accepted: true },
      200,
      corsOrigin,
      isHttps
    );
  }

  // role === 'claimer'
  const headers = await authenticateSelfSignedRequest({
    request,
    env,
    pathname,
    rawBody,
    publicJwk: pubSignB,
    nonceNamespace: 'reveal',
    nowMs,
  });
  if (headers.deviceId !== row.claimer_device_id) {
    throw new ApiError(403, 'device_mismatch', 'Request device does not match claiming device.');
  }
  if (!initSlot.revealA) {
    throw new ApiError(409, 'pairing_not_ready', 'Waiting for initiator reveal before claimer reveal.');
  }
  if (claimSlot.revealB) {
    throw new ApiError(409, 'reveal_already_submitted', 'Claimer reveal was already submitted.');
  }

  const ePubB = await validatePublicP256Jwk(body.ePubB, 'ecdh', 'ePubB');
  const idEcdhPubB = await validatePublicP256Jwk(body.idEcdhPubB, 'ecdh', 'idEcdhPubB');
  if (timingSafeEqualStrings(canonicalizeJwk(idEcdhPubB), canonicalizeJwk(ePubB))) {
    throw new ApiError(
      400,
      'invalid_jwk',
      'idEcdhPubB must be distinct from the ephemeral pairing key ePubB.'
    );
  }
  const nonceB = assertPairingNonce(body.nonceB, 'nonceB');
  const computedCommitB = await sha256Hex(
    canonicalizePairingCommitB({
      claimerDeviceId: row.claimer_device_id,
      pubSignB,
      idEcdhPubB,
      ePubB,
      nonceB,
    })
  );
  if (!timingSafeEqualStrings(computedCommitB, claimSlot.commitB)) {
    throw new ApiError(400, 'commitment_mismatch', 'Claimer reveal does not match commitB.');
  }

  const transcriptMsg = canonicalizePairingTranscript({
    pairingId: row.pairing_id,
    groupId: row.group_id,
    initiatorDeviceId: row.initiator_device_id,
    claimerDeviceId: row.claimer_device_id,
    pubSignA,
    pubSignB,
    idEcdhPubA: initSlot.revealA.idEcdhPubA,
    idEcdhPubB,
    commitA: initSlot.commitA,
    commitB: claimSlot.commitB,
    ePubA: initSlot.revealA.ePubA,
    ePubB,
    nonceA: initSlot.revealA.nonceA,
    nonceB,
  });
  const sigOk = await verifyCanonicalSignature({
    publicJwk: pubSignB,
    signatureBase64: body.sigB,
    message: transcriptMsg,
  });
  if (!sigOk) {
    throw new ApiError(401, 'invalid_signature', 'Claimer reveal signature verification failed.');
  }

  const nextClaimJson = JSON.stringify({
    v: PAIRING_PROTOCOL_VERSION,
    commitB: claimSlot.commitB,
    revealB: {
      v: PAIRING_PROTOCOL_VERSION,
      ePubB,
      idEcdhPubB,
      nonceB,
      sigB: String(body.sigB),
    },
  } satisfies StoredClaimerSlotV2);

  const updated = await env.DB.prepare(
    `UPDATE pairings
     SET claimer_e_pub_jwk = ?
     WHERE pairing_id = ?
       AND status = 'claimed'
       AND expires_at > ?
       AND claimer_e_pub_jwk = ?`
  )
    .bind(nextClaimJson, pairingId, nowMs, row.claimer_e_pub_jwk)
    .run();

  if (updated.meta.changes !== 1) {
    throw new ApiError(409, 'reveal_conflict', 'Claimer reveal conflicted with another request.');
  }

  return jsonResponse(
    { v: PAIRING_PROTOCOL_VERSION, pairingId, role: 'claimer', accepted: true },
    200,
    corsOrigin,
    isHttps
  );
}

export async function handlePairApprove(
  request: Request,
  env: Env,
  pathname: string,
  pairingId: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'pair');
  assertJsonContentType(request);
  const rawBody = await readBodyTextWithLimit(request, MAX_CONTROL_BODY_BYTES);
  const authDevice = await authenticateMemberDevice({
    request,
    env,
    pathname,
    rawBody,
    nowMs,
  });
  const body = parseJsonObject(rawBody);

  assertPairingVersionV2(body.v);
  const claimerDeviceId = assertSafeId(body.claimerDeviceId, 'claimerDeviceId');
  const claimerPubSignJwk = await validatePublicP256Jwk(
    body.claimerPubSignJwk,
    'sign',
    'claimerPubSignJwk'
  );
  const rosterSig = validateRosterSig(body.rosterSig);

  const row = await env.DB.prepare('SELECT * FROM pairings WHERE pairing_id = ?')
    .bind(pairingId)
    .first<PairingRow>();

  if (!row || row.group_id !== authDevice.groupId || row.initiator_device_id !== authDevice.deviceId) {
    throw new ApiError(404, 'pairing_not_found', 'Pairing session not found.');
  }
  if (row.expires_at <= nowMs) {
    await env.DB.prepare('DELETE FROM pairings WHERE pairing_id = ?').bind(pairingId).run();
    throw new ApiError(410, 'pairing_expired', 'Pairing session has expired.');
  }
  if (
    row.status !== 'claimed' ||
    !row.claimer_device_id ||
    !row.claimer_pub_sign_jwk ||
    !row.claimer_e_pub_jwk
  ) {
    throw new ApiError(409, 'pairing_not_ready', 'Pairing session is not in a claimable state.');
  }

  const initSlot = parseInitiatorSlotV2(row.initiator_e_pub_jwk);
  const claimSlot = parseClaimerSlotV2(row.claimer_e_pub_jwk);
  if (!initSlot.revealA || !claimSlot.revealB) {
    throw new ApiError(
      409,
      'pairing_not_ready',
      'Both commitment reveals must complete before approval.'
    );
  }

  const storedClaimerJwk = await validatePublicP256Jwk(
    JSON.parse(row.claimer_pub_sign_jwk) as unknown,
    'sign',
    'stored claimerPubSignJwk'
  );

  if (
    row.claimer_device_id !== claimerDeviceId ||
    !timingSafeEqualStrings(
      canonicalizeJwk(storedClaimerJwk),
      canonicalizeJwk(claimerPubSignJwk)
    )
  ) {
    throw new ApiError(
      409,
      'claimer_mismatch',
      'Claiming device identity does not match the claimed pairing slot.'
    );
  }

  const pubSignA = await validatePublicP256Jwk(
    JSON.parse(row.initiator_pub_sign_jwk) as unknown,
    'sign',
    'stored pubSignA'
  );
  const transcriptHash = await sha256Hex(
    canonicalizePairingTranscript({
      pairingId: row.pairing_id,
      groupId: row.group_id,
      initiatorDeviceId: row.initiator_device_id,
      claimerDeviceId: row.claimer_device_id,
      pubSignA,
      pubSignB: storedClaimerJwk,
      idEcdhPubA: initSlot.revealA.idEcdhPubA,
      idEcdhPubB: claimSlot.revealB.idEcdhPubB,
      commitA: initSlot.commitA,
      commitB: claimSlot.commitB,
      ePubA: initSlot.revealA.ePubA,
      ePubB: claimSlot.revealB.ePubB,
      nonceA: initSlot.revealA.nonceA,
      nonceB: claimSlot.revealB.nonceB,
    })
  );

  const wrappedBundleJson = validateWrappedBundleJson(body.wrappedBundle, {
    pairingId: row.pairing_id,
    contextId: row.pairing_id,
    fromDeviceId: authDevice.deviceId,
    toDeviceId: claimerDeviceId,
    keyEpoch: authDevice.currentKeyEpoch,
    transcriptHash,
  });

  // Atomic device-cap enforcement inside one transaction:
  // Statement 0 inserts the claimer ONLY if the pairing is still claimed/unexpired AND
  // active group devices < MAX_DEVICES_PER_GROUP. Statement 1 marks approved ONLY if
  // that active device row exists in this group, preventing concurrent approvals from
  // bypassing MAX_DEVICES_PER_GROUP or hitting duplicate UNIQUE errors.
  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO devices (
        device_id, group_id, pub_sign_jwk, key_epoch_hint, created_at, last_seen_at
      )
      SELECT ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM pairings
        WHERE pairing_id = ? AND status = 'claimed' AND expires_at > ?
      )
      AND (
        SELECT COUNT(*) FROM devices
        WHERE group_id = ? AND revoked_at IS NULL
      ) < ?`
    ).bind(
      claimerDeviceId,
      authDevice.groupId,
      JSON.stringify(storedClaimerJwk),
      authDevice.currentKeyEpoch,
      nowMs,
      nowMs,
      pairingId,
      nowMs,
      authDevice.groupId,
      MAX_DEVICES_PER_GROUP
    ),
    env.DB.prepare(
      `UPDATE pairings
       SET status = 'approved',
           wrapped_bundle_json = ?,
           roster_sig = ?
       WHERE pairing_id = ?
         AND status = 'claimed'
         AND expires_at > ?
         AND EXISTS (
           SELECT 1 FROM devices
           WHERE device_id = ? AND group_id = ? AND revoked_at IS NULL
         )`
    ).bind(
      wrappedBundleJson,
      rosterSig,
      pairingId,
      nowMs,
      claimerDeviceId,
      authDevice.groupId
    ),
  ]);

  if ((batchRes[0]?.meta.changes ?? 0) !== 1 || (batchRes[1]?.meta.changes ?? 0) !== 1) {
    const activeAfter = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM devices WHERE group_id = ? AND revoked_at IS NULL'
    )
      .bind(authDevice.groupId)
      .first<{ cnt: number }>();
    if ((activeAfter?.cnt ?? 0) >= MAX_DEVICES_PER_GROUP) {
      throw new ApiError(
        409,
        'max_devices_reached',
        `This sync group has reached the maximum of ${MAX_DEVICES_PER_GROUP} active devices.`
      );
    }
    throw new ApiError(409, 'pairing_not_ready', 'Pairing approval conflicted with another request.');
  }

  return jsonResponse(
    {
      v: PAIRING_PROTOCOL_VERSION,
      pairingId,
      status: 'approved',
      registeredDeviceId: claimerDeviceId,
      currentKeyEpoch: authDevice.currentKeyEpoch,
    },
    200,
    corsOrigin,
    isHttps
  );
}

export async function handlePairCancel(
  request: Request,
  env: Env,
  pathname: string,
  pairingId: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'pair');
  const authDevice = await authenticateMemberDevice({
    request,
    env,
    pathname,
    rawBody: '',
    nowMs,
  });

  const deleted = await env.DB.prepare(
    `DELETE FROM pairings
     WHERE pairing_id = ? AND group_id = ? AND initiator_device_id = ?`
  )
    .bind(pairingId, authDevice.groupId, authDevice.deviceId)
    .run();

  if (deleted.meta.changes === 0) {
    throw new ApiError(404, 'pairing_not_found', 'Pairing session not found.');
  }

  return jsonResponse({ pairingId, status: 'cancelled' }, 200, corsOrigin, isHttps);
}

export async function handlePairResult(
  request: Request,
  env: Env,
  pathname: string,
  pairingId: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'sync');

  const row = await env.DB.prepare('SELECT * FROM pairings WHERE pairing_id = ?')
    .bind(pairingId)
    .first<PairingRow>();

  if (!row) {
    throw new ApiError(404, 'pairing_not_found', 'Pairing session not found.');
  }
  if (row.expires_at <= nowMs) {
    await env.DB.prepare('DELETE FROM pairings WHERE pairing_id = ?').bind(pairingId).run();
    throw new ApiError(410, 'pairing_expired', 'Pairing session has expired.');
  }
  if (!row.claimer_device_id || !row.claimer_pub_sign_jwk || !row.claimer_e_pub_jwk) {
    throw new ApiError(401, 'unauthorized', 'Pairing session has not been claimed.');
  }

  const claimerJwk = await validatePublicP256Jwk(
    JSON.parse(row.claimer_pub_sign_jwk) as unknown,
    'sign',
    'claimer pubSignJwk'
  );

  const headers = await authenticateSelfSignedRequest({
    request,
    env,
    pathname,
    rawBody: '',
    publicJwk: claimerJwk,
    nonceNamespace: 'result',
    nowMs,
  });

  if (headers.deviceId !== row.claimer_device_id) {
    throw new ApiError(403, 'device_mismatch', 'Request device does not match claiming device.');
  }

  const initSlot = parseInitiatorSlotV2(row.initiator_e_pub_jwk);
  const claimSlot = parseClaimerSlotV2(row.claimer_e_pub_jwk);

  if (row.status === 'claimed') {
    return jsonResponse(
      {
        v: PAIRING_PROTOCOL_VERSION,
        status: 'pending',
        stage: !initSlot.revealA
          ? 'awaiting_initiator_reveal'
          : !claimSlot.revealB
            ? 'awaiting_claimer_reveal'
            : 'awaiting_approval',
        expiresAt: row.expires_at,
        revealA: initSlot.revealA ?? null,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  if (
    row.status !== 'approved' ||
    !row.wrapped_bundle_json ||
    !row.roster_sig ||
    !initSlot.revealA ||
    !claimSlot.revealB
  ) {
    throw new ApiError(409, 'pairing_not_ready', 'Pairing session is not approved.');
  }

  // Ensure the approved device wasn't immediately revoked before picking up the bundle.
  const deviceRow = await env.DB.prepare(
    `SELECT d.revoked_at, g.current_key_epoch
     FROM devices d
     INNER JOIN groups g ON g.group_id = d.group_id
     WHERE d.device_id = ? AND d.group_id = ?`
  )
    .bind(row.claimer_device_id, row.group_id)
    .first<{ revoked_at: number | null; current_key_epoch: number }>();

  if (!deviceRow || deviceRow.revoked_at !== null) {
    await env.DB.prepare('DELETE FROM pairings WHERE pairing_id = ?').bind(pairingId).run();
    throw new ApiError(403, 'device_revoked', 'Device was revoked before completing pairing.');
  }

  // Atomic single-delivery deletion guarantees zero leftover wrapped key material on server.
  const consumed = await env.DB.prepare(
    `DELETE FROM pairings
     WHERE pairing_id = ?
       AND status = 'approved'
       AND expires_at > ?
       AND claimer_device_id = ?
     RETURNING group_id, initiator_device_id, initiator_pub_sign_jwk,
               wrapped_bundle_json, roster_sig`
  )
    .bind(pairingId, nowMs, row.claimer_device_id)
    .first<{
      group_id: string;
      initiator_device_id: string;
      initiator_pub_sign_jwk: string;
      wrapped_bundle_json: string;
      roster_sig: string;
    }>();

  if (!consumed) {
    throw new ApiError(404, 'pairing_not_found', 'Pairing result has already been retrieved.');
  }

  return jsonResponse(
    {
      v: PAIRING_PROTOCOL_VERSION,
      status: 'approved',
      groupId: consumed.group_id,
      initiatorDeviceId: consumed.initiator_device_id,
      initiatorPubSignJwk: JSON.parse(consumed.initiator_pub_sign_jwk) as PublicP256Jwk,
      revealA: initSlot.revealA,
      wrappedBundle: JSON.parse(consumed.wrapped_bundle_json) as Record<string, unknown>,
      rosterSig: consumed.roster_sig,
      keyEpoch: deviceRow.current_key_epoch,
    },
    200,
    corsOrigin,
    isHttps
  );
}
