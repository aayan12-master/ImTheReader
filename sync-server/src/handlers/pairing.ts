import {
  MAX_CONTROL_BODY_BYTES,
  PAIR_CLAIM_IP_LIMIT,
  PAIR_INIT_IP_LIMIT,
  PAIR_MAX_ACTIVE_PER_GROUP,
  PAIR_MAX_ATTEMPTS,
  type Env,
} from '../env.ts';
import {
  authenticateMemberDevice,
  authenticateSelfSignedRequest,
  enforceDistributedIpRateLimit,
  enforceEdgeRateLimit,
  extractAuthHeaders,
} from '../auth.ts';
import {
  canonicalizeJwk,
  timingSafeEqualStrings,
  validatePublicP256Jwk,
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
  assertSafeId,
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

async function incrementClaimAttemptsByLookup(
  env: Env,
  lookupId: string,
  nowMs: number
): Promise<void> {
  await env.DB.prepare(
    'UPDATE pairings SET attempts = attempts + 1 WHERE lookup_id = ? AND expires_at > ?'
  )
    .bind(lookupId, nowMs)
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

  const lookupId = assertLookupId(body.lookupId);
  const groupId = assertSafeId(body.groupId, 'groupId');
  const ePubA = await validatePublicP256Jwk(body.ePubA, 'ecdh', 'ePubA');
  const ttlMs = clampPairTtlMs(body.ttlMs);
  const expiresAt = nowMs + ttlMs;
  const pairingId = `pair-${crypto.randomUUID()}`;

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

    const activeCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM pairings
       WHERE group_id = ? AND status IN ('waiting', 'claimed') AND expires_at > ?`
    )
      .bind(groupId, nowMs)
      .first<{ cnt: number }>();

    if ((activeCount?.cnt ?? 0) >= PAIR_MAX_ACTIVE_PER_GROUP) {
      throw new ApiError(
        429,
        'too_many_active_pairings',
        'Too many active pairing codes for this group. Cancel one or wait for expiry.'
      );
    }

    try {
      await env.DB.prepare(
        `INSERT INTO pairings (
          pairing_id, lookup_id, group_id, initiator_device_id,
          initiator_e_pub_jwk, initiator_pub_sign_jwk, status, attempts,
          created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'waiting', 0, ?, ?)`
      )
        .bind(
          pairingId,
          lookupId,
          groupId,
          authDevice.deviceId,
          JSON.stringify(ePubA),
          JSON.stringify(pubSignToStore),
          nowMs,
          expiresAt
        )
        .run();
    } catch {
      throw new ApiError(409, 'pairing_conflict', 'Pairing slot collision — generate a new code.');
    }

    return jsonResponse(
      {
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
        lookupId,
        groupId,
        headers.deviceId,
        JSON.stringify(ePubA),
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

  const lookupId = assertLookupId(body.lookupId);
  const ePubB = await validatePublicP256Jwk(body.ePubB, 'ecdh', 'ePubB');
  const pubSignB = await validatePublicP256Jwk(body.pubSignB, 'sign', 'pubSignB');
  const encDeviceInfoB = validateEncDeviceInfo(body.encDeviceInfoB);

  const authHeaders = await authenticateSelfSignedRequest({
    request,
    env,
    pathname,
    rawBody,
    publicJwk: pubSignB,
    nonceNamespace: 'claim',
    nowMs,
    onInvalidSignature: async () => {
      await incrementClaimAttemptsByLookup(env, lookupId, nowMs);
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

  // Single atomic conditional transition ensures a pairing code can be claimed strictly once.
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
     RETURNING pairing_id, initiator_e_pub_jwk, initiator_pub_sign_jwk, expires_at`
  )
    .bind(
      authHeaders.deviceId,
      JSON.stringify(ePubB),
      JSON.stringify(pubSignB),
      encDeviceInfoB,
      lookupId,
      nowMs,
      PAIR_MAX_ATTEMPTS
    )
    .first<{
      pairing_id: string;
      initiator_e_pub_jwk: string;
      initiator_pub_sign_jwk: string;
      expires_at: number;
    }>();

  if (!claimed) {
    const existing = await env.DB.prepare(
      'SELECT status, attempts, expires_at FROM pairings WHERE lookup_id = ?'
    )
      .bind(lookupId)
      .first<{ status: string; attempts: number; expires_at: number }>();

    if (!existing) {
      throw new ApiError(404, 'pairing_not_found', 'Pairing code was not found.');
    }
    if (existing.expires_at <= nowMs) {
      await env.DB.prepare('DELETE FROM pairings WHERE lookup_id = ?').bind(lookupId).run();
      throw new ApiError(410, 'pairing_expired', 'Pairing code has expired.');
    }
    await incrementClaimAttemptsByLookup(env, lookupId, nowMs);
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

  return jsonResponse(
    {
      pairingId: claimed.pairing_id,
      ePubA: JSON.parse(claimed.initiator_e_pub_jwk) as PublicP256Jwk,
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
      { pairingId: row.pairing_id, status: 'expired', expiresAt: row.expires_at },
      200,
      corsOrigin,
      isHttps
    );
  }

  if (row.status === 'waiting') {
    return jsonResponse(
      { pairingId: row.pairing_id, status: 'waiting', expiresAt: row.expires_at },
      200,
      corsOrigin,
      isHttps
    );
  }

  return jsonResponse(
    {
      pairingId: row.pairing_id,
      status: row.status,
      expiresAt: row.expires_at,
      claimerDeviceId: row.claimer_device_id,
      ePubB: row.claimer_e_pub_jwk
        ? (JSON.parse(row.claimer_e_pub_jwk) as PublicP256Jwk)
        : null,
      pubSignB: row.claimer_pub_sign_jwk
        ? (JSON.parse(row.claimer_pub_sign_jwk) as PublicP256Jwk)
        : null,
      encDeviceInfoB: row.enc_device_info,
    },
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

  const claimerDeviceId = assertSafeId(body.claimerDeviceId, 'claimerDeviceId');
  const claimerPubSignJwk = await validatePublicP256Jwk(
    body.claimerPubSignJwk,
    'sign',
    'claimerPubSignJwk'
  );
  const wrappedBundleJson = validateWrappedBundleJson(body.wrappedBundle);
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
  if (row.status !== 'claimed' || !row.claimer_device_id || !row.claimer_pub_sign_jwk) {
    throw new ApiError(409, 'pairing_not_ready', 'Pairing session is not in a claimable state.');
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

  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pairings
       SET status = 'approved',
           wrapped_bundle_json = ?,
           roster_sig = ?
       WHERE pairing_id = ?
         AND status = 'claimed'
         AND expires_at > ?`
    ).bind(wrappedBundleJson, rosterSig, pairingId, nowMs),
    env.DB.prepare(
      `INSERT INTO devices (
        device_id, group_id, pub_sign_jwk, key_epoch_hint, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      claimerDeviceId,
      authDevice.groupId,
      JSON.stringify(storedClaimerJwk),
      authDevice.currentKeyEpoch,
      nowMs,
      nowMs
    ),
  ]);

  if ((batchRes[0]?.meta.changes ?? 0) !== 1) {
    throw new ApiError(409, 'pairing_not_ready', 'Pairing approval conflicted with another request.');
  }

  return jsonResponse(
    {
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
  if (!row.claimer_device_id || !row.claimer_pub_sign_jwk) {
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

  if (row.status === 'claimed') {
    return jsonResponse(
      { status: 'pending', expiresAt: row.expires_at },
      200,
      corsOrigin,
      isHttps
    );
  }

  if (row.status !== 'approved' || !row.wrapped_bundle_json || !row.roster_sig) {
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
      status: 'approved',
      groupId: consumed.group_id,
      initiatorDeviceId: consumed.initiator_device_id,
      initiatorPubSignJwk: JSON.parse(consumed.initiator_pub_sign_jwk) as PublicP256Jwk,
      wrappedBundle: JSON.parse(consumed.wrapped_bundle_json) as Record<string, unknown>,
      rosterSig: consumed.roster_sig,
      keyEpoch: deviceRow.current_key_epoch,
    },
    200,
    corsOrigin,
    isHttps
  );
}
