import { MAX_CONTROL_BODY_BYTES, type Env } from '../env.ts';
import { authenticateMemberDevice, enforceEdgeRateLimit } from '../auth.ts';
import { timingSafeEqualStrings, type PublicP256Jwk } from '../crypto.ts';
import {
  ApiError,
  assertJsonContentType,
  jsonResponse,
  parseJsonObject,
  readBodyTextWithLimit,
} from '../http.ts';
import { assertSha256Hex } from '../validation.ts';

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
      // N4: Guard key_epoch_hint BEFORE bumping groups.current_key_epoch inside one atomic batch
      // so a losing concurrent update never modifies the caller's hint.
      const batchRes = await env.DB.batch([
        env.DB.prepare(
          `UPDATE devices
           SET key_epoch_hint = ?
           WHERE device_id = ?
             AND group_id = ?
             AND revoked_at IS NULL
             AND EXISTS (
               SELECT 1 FROM groups
               WHERE group_id = ? AND current_key_epoch = ?
             )`
        ).bind(
          newKeyEpoch,
          authDevice.deviceId,
          authDevice.groupId,
          authDevice.groupId,
          authDevice.currentKeyEpoch
        ),
        env.DB.prepare(
          `UPDATE groups
           SET current_key_epoch = ?, updated_at = ?, last_epoch_device_id = ?, last_epoch_token = NULL
           WHERE group_id = ? AND current_key_epoch = ?
           RETURNING current_key_epoch`
        ).bind(newKeyEpoch, nowMs, authDevice.deviceId, authDevice.groupId, authDevice.currentKeyEpoch),
      ]);
      const updated = batchRes[1]?.results?.[0] as { current_key_epoch: number } | undefined;
      if (updated) {
        actualEpoch = updated.current_key_epoch;
      } else {
        const currentRow = await env.DB.prepare(
          'SELECT current_key_epoch FROM groups WHERE group_id = ?'
        )
          .bind(authDevice.groupId)
          .first<{ current_key_epoch: number }>();
        actualEpoch = currentRow?.current_key_epoch ?? authDevice.currentKeyEpoch;
      }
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

  let epochUpdateIdx: number | null = null;
  if (newKeyEpoch !== undefined) {
    // N4: Execute the guarded key_epoch_hint update immediately BEFORE the conditional
    // groups.current_key_epoch bump inside the same atomic batch transaction.
    // If a rival already advanced the epoch before this batch executes, BOTH statements
    // match 0 rows (and a self-revoke also skips the hint update via revoked_at IS NULL).
    stmts.push(
      env.DB.prepare(
        `UPDATE devices
         SET key_epoch_hint = ?
         WHERE device_id = ?
           AND group_id = ?
           AND revoked_at IS NULL
           AND EXISTS (
             SELECT 1 FROM groups
             WHERE group_id = ? AND current_key_epoch = ?
           )`
      ).bind(
        newKeyEpoch,
        authDevice.deviceId,
        authDevice.groupId,
        authDevice.groupId,
        authDevice.currentKeyEpoch
      )
    );
    epochUpdateIdx = stmts.length;
    stmts.push(
      env.DB.prepare(
        `UPDATE groups
         SET current_key_epoch = ?, updated_at = ?, last_epoch_device_id = ?, last_epoch_token = NULL
         WHERE group_id = ? AND current_key_epoch = ?`
      ).bind(newKeyEpoch, nowMs, authDevice.deviceId, authDevice.groupId, authDevice.currentKeyEpoch)
    );
  }

  const batchResults = await env.DB.batch(stmts);
  if (epochUpdateIdx !== null && (batchResults[epochUpdateIdx]?.meta.changes ?? 0) !== 1) {
    const currentRow = await env.DB.prepare(
      'SELECT current_key_epoch FROM groups WHERE group_id = ?'
    )
      .bind(authDevice.groupId)
      .first<{ current_key_epoch: number }>();
    effectiveEpoch = currentRow?.current_key_epoch ?? authDevice.currentKeyEpoch;
  }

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
  const rotationToken =
    body.rotationToken === undefined
      ? undefined
      : assertSha256Hex(body.rotationToken, 'rotationToken');

  const updated = await env.DB.prepare(
    `UPDATE groups
     SET current_key_epoch = ?,
         updated_at = ?,
         last_epoch_device_id = ?,
         last_epoch_token = ?
     WHERE group_id = ? AND current_key_epoch = ?
     RETURNING current_key_epoch`
  )
    .bind(
      newKeyEpoch,
      nowMs,
      authDevice.deviceId,
      rotationToken ?? null,
      authDevice.groupId,
      newKeyEpoch - 1
    )
    .first<{ current_key_epoch: number }>();

  if (!updated) {
    // L-new: Strictly bounded idempotent replay for lost responses.
    // Never infer acceptance from current_key_epoch alone: require exact current epoch,
    // exact authenticated caller deviceId, and constant-time matching rotationToken.
    if (rotationToken !== undefined) {
      const groupRow = await env.DB.prepare(
        `SELECT current_key_epoch, last_epoch_device_id, last_epoch_token
         FROM groups
         WHERE group_id = ?`
      )
        .bind(authDevice.groupId)
        .first<{
          current_key_epoch: number;
          last_epoch_device_id: string | null;
          last_epoch_token: string | null;
        }>();

      if (
        groupRow &&
        groupRow.current_key_epoch === newKeyEpoch &&
        groupRow.last_epoch_device_id === authDevice.deviceId &&
        typeof groupRow.last_epoch_token === 'string' &&
        timingSafeEqualStrings(groupRow.last_epoch_token, rotationToken)
      ) {
        await env.DB.prepare(
          'UPDATE devices SET key_epoch_hint = ? WHERE device_id = ? AND group_id = ?'
        )
          .bind(newKeyEpoch, authDevice.deviceId, authDevice.groupId)
          .run();

        return jsonResponse(
          {
            groupId: authDevice.groupId,
            currentKeyEpoch: newKeyEpoch,
            idempotentReplay: true,
            rotationToken,
          },
          200,
          corsOrigin,
          isHttps
        );
      }
    }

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
    {
      groupId: authDevice.groupId,
      currentKeyEpoch: updated.current_key_epoch,
      idempotentReplay: false,
      ...(rotationToken !== undefined ? { rotationToken } : {}),
    },
    200,
    corsOrigin,
    isHttps
  );
}
