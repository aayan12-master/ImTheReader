import { MAX_CONTROL_BODY_BYTES, type Env } from '../env.ts';
import { authenticateMemberDevice, enforceEdgeRateLimit } from '../auth.ts';
import type { PublicP256Jwk } from '../crypto.ts';
import {
  ApiError,
  assertJsonContentType,
  jsonResponse,
  parseJsonObject,
  readBodyTextWithLimit,
} from '../http.ts';

interface DeviceListRow {
  device_id: string;
  pub_sign_jwk: string;
  key_epoch_hint: number;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
}

export async function handleListDevices(
  request: Request,
  env: Env,
  pathname: string,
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

  const rows = await env.DB.prepare(
    `SELECT device_id, pub_sign_jwk, key_epoch_hint, created_at, last_seen_at, revoked_at
     FROM devices
     WHERE group_id = ?
     ORDER BY created_at ASC`
  )
    .bind(authDevice.groupId)
    .all<DeviceListRow>();

  return jsonResponse(
    {
      groupId: authDevice.groupId,
      currentKeyEpoch: authDevice.currentKeyEpoch,
      devices: rows.results.map((r) => ({
        deviceId: r.device_id,
        pubSignJwk: JSON.parse(r.pub_sign_jwk) as PublicP256Jwk,
        keyEpochHint: r.key_epoch_hint,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        revokedAt: r.revoked_at,
      })),
    },
    200,
    corsOrigin,
    isHttps
  );
}

export async function handleRevokeDevice(
  request: Request,
  env: Env,
  pathname: string,
  targetDeviceId: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'sync');
  const contentType = request.headers.get('Content-Type');
  let rawBody = '';
  let newKeyEpoch: number | undefined;

  if (request.body || contentType) {
    if (contentType) {
      assertJsonContentType(request);
    }
    rawBody = await readBodyTextWithLimit(request, MAX_CONTROL_BODY_BYTES);
    if (rawBody.trim().length > 0) {
      const body = parseJsonObject(rawBody);
      if (body.newKeyEpoch !== undefined) {
        if (
          typeof body.newKeyEpoch !== 'number' ||
          !Number.isSafeInteger(body.newKeyEpoch)
        ) {
          throw new ApiError(400, 'invalid_key_epoch', 'newKeyEpoch must be an integer.');
        }
        newKeyEpoch = body.newKeyEpoch;
      }
    }
  }

  const authDevice = await authenticateMemberDevice({
    request,
    env,
    pathname,
    rawBody,
    nowMs,
  });

  const target = await env.DB.prepare(
    'SELECT device_id, group_id, revoked_at FROM devices WHERE device_id = ? AND group_id = ?'
  )
    .bind(targetDeviceId, authDevice.groupId)
    .first<{ device_id: string; group_id: string; revoked_at: number | null }>();

  if (!target) {
    throw new ApiError(404, 'device_not_found', 'Target device was not found in this sync group.');
  }

  let effectiveEpoch = authDevice.currentKeyEpoch;
  if (newKeyEpoch !== undefined) {
    if (newKeyEpoch !== authDevice.currentKeyEpoch + 1) {
      throw new ApiError(
        409,
        'invalid_key_epoch',
        `newKeyEpoch must equal ${authDevice.currentKeyEpoch + 1}.`
      );
    }
    effectiveEpoch = newKeyEpoch;
  }

  if (target.revoked_at !== null) {
    let actualEpoch = authDevice.currentKeyEpoch;
    if (newKeyEpoch !== undefined) {
      const updated = await env.DB.prepare(
        `UPDATE groups
         SET current_key_epoch = ?, updated_at = ?
         WHERE group_id = ? AND current_key_epoch = ?
         RETURNING current_key_epoch`
      )
        .bind(newKeyEpoch, nowMs, authDevice.groupId, authDevice.currentKeyEpoch)
        .first<{ current_key_epoch: number }>();
      actualEpoch = updated?.current_key_epoch ?? authDevice.currentKeyEpoch;
    }
    return jsonResponse(
      {
        revoked: true,
        alreadyRevoked: true,
        targetDeviceId,
        revokedAt: target.revoked_at,
        currentKeyEpoch: actualEpoch,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  const stmts = [
    // 1. Immediately revoke device so future requests return 403 device_revoked
    env.DB.prepare(
      'UPDATE devices SET revoked_at = ? WHERE device_id = ? AND group_id = ? AND revoked_at IS NULL'
    ).bind(nowMs, targetDeviceId, authDevice.groupId),
    // 2. Drop all pending deliveries for the revoked device
    env.DB.prepare(
      'DELETE FROM packet_deliveries WHERE group_id = ? AND recipient_device_id = ?'
    ).bind(authDevice.groupId, targetDeviceId),
    // 3. Remove any packets left with zero remaining recipients
    env.DB.prepare(
      `DELETE FROM packets
       WHERE group_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM packet_deliveries pd
           WHERE pd.group_id = packets.group_id AND pd.packet_id = packets.packet_id
         )`
    ).bind(authDevice.groupId),
    // 4. Cancel any in-flight pairings initiated or claimed by the revoked device
    env.DB.prepare(
      `DELETE FROM pairings
       WHERE group_id = ?
         AND (initiator_device_id = ? OR claimer_device_id = ?)`
    ).bind(authDevice.groupId, targetDeviceId, targetDeviceId),
  ];

  if (newKeyEpoch !== undefined) {
    stmts.push(
      env.DB.prepare(
        `UPDATE groups
         SET current_key_epoch = ?, updated_at = ?
         WHERE group_id = ? AND current_key_epoch = ?`
      ).bind(newKeyEpoch, nowMs, authDevice.groupId, authDevice.currentKeyEpoch)
    );
    stmts.push(
      env.DB.prepare(
        'UPDATE devices SET key_epoch_hint = ? WHERE device_id = ? AND group_id = ?'
      ).bind(newKeyEpoch, authDevice.deviceId, authDevice.groupId)
    );
  }

  await env.DB.batch(stmts);

  return jsonResponse(
    {
      revoked: true,
      alreadyRevoked: false,
      targetDeviceId,
      revokedAt: nowMs,
      currentKeyEpoch: effectiveEpoch,
    },
    200,
    corsOrigin,
    isHttps
  );
}

export async function handleAdvanceEpoch(
  request: Request,
  env: Env,
  pathname: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'sync');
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

  const newKeyEpoch = body.newKeyEpoch;
  if (typeof newKeyEpoch !== 'number' || !Number.isSafeInteger(newKeyEpoch) || newKeyEpoch < 2) {
    throw new ApiError(400, 'invalid_key_epoch', 'newKeyEpoch must be an integer >= 2.');
  }

  const updated = await env.DB.prepare(
    `UPDATE groups
     SET current_key_epoch = ?, updated_at = ?
     WHERE group_id = ? AND current_key_epoch = ?
     RETURNING current_key_epoch`
  )
    .bind(newKeyEpoch, nowMs, authDevice.groupId, newKeyEpoch - 1)
    .first<{ current_key_epoch: number }>();

  if (!updated) {
    throw new ApiError(
      409,
      'invalid_key_epoch',
      `newKeyEpoch must equal ${authDevice.currentKeyEpoch + 1}.`
    );
  }

  await env.DB.prepare(
    'UPDATE devices SET key_epoch_hint = ? WHERE device_id = ? AND group_id = ?'
  )
    .bind(newKeyEpoch, authDevice.deviceId, authDevice.groupId)
    .run();

  return jsonResponse(
    { groupId: authDevice.groupId, currentKeyEpoch: updated.current_key_epoch },
    200,
    corsOrigin,
    isHttps
  );
}
