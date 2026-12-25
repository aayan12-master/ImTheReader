import {
  D1_IN_CHUNK_SIZE,
  MAX_CONTROL_BODY_BYTES,
  MAX_FANOUT_STATEMENTS_PER_BATCH,
  MAX_GROUP_MAILBOX_BYTES,
  MAX_PULL_LIMIT,
  MAX_PUSH_BODY_BYTES,
  PACKET_RETENTION_TTL_MS,
  type D1PreparedStatement,
  type Env,
} from '../env.ts';
import { authenticateMemberDevice, enforceEdgeRateLimit } from '../auth.ts';
import {
  ApiError,
  assertJsonContentType,
  jsonResponse,
  parseJsonObject,
  readBodyTextWithLimit,
} from '../http.ts';
import {
  validateAckPacketIds,
  validatePushBatch,
  type ValidatedSyncPacket,
} from '../validation.ts';

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function handleSyncPush(
  request: Request,
  env: Env,
  pathname: string,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'sync');
  assertJsonContentType(request);
  const rawBody = await readBodyTextWithLimit(request, MAX_PUSH_BODY_BYTES);
  const authDevice = await authenticateMemberDevice({
    request,
    env,
    pathname,
    rawBody,
    nowMs,
  });
  const body = parseJsonObject(rawBody);

  const validated = validatePushBatch(
    body.packets,
    authDevice.groupId,
    authDevice.deviceId
  );

  const acceptedOpIds: string[] = [];
  const rejectedOpIds: Array<{ opId: string; reason: string }> = [];
  const epochMatching: ValidatedSyncPacket[] = [];
  const seenInBatch = new Set<string>();

  for (const pkt of validated) {
    if (seenInBatch.has(pkt.packetId)) {
      // Idempotent deduplication within the same batch
      continue;
    }
    seenInBatch.add(pkt.packetId);

    if (pkt.keyEpoch < authDevice.currentKeyEpoch) {
      rejectedOpIds.push({ opId: pkt.packetId, reason: 'stale_key_epoch' });
      continue;
    }
    if (pkt.keyEpoch > authDevice.currentKeyEpoch) {
      rejectedOpIds.push({ opId: pkt.packetId, reason: 'future_key_epoch' });
      continue;
    }
    epochMatching.push(pkt);
  }

  if (epochMatching.length === 0) {
    return jsonResponse(
      {
        acceptedOpIds,
        rejectedOpIds,
        currentKeyEpoch: authDevice.currentKeyEpoch,
        deliveredTo: 0,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  // Check which packetIds already exist, scoped by sender_device_id so different senders
  // reusing the same packetId are explicitly rejected rather than falsely acknowledged.
  const existingSenderByPacketId = new Map<string, string>();
  for (const chunk of chunkArray(epochMatching.map((p) => p.packetId), D1_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const found = await env.DB.prepare(
      `SELECT packet_id, sender_device_id FROM packets
       WHERE group_id = ? AND packet_id IN (${placeholders})`
    )
      .bind(authDevice.groupId, ...chunk)
      .all<{ packet_id: string; sender_device_id: string }>();
    for (const row of found.results) {
      existingSenderByPacketId.set(row.packet_id, row.sender_device_id);
    }
  }

  const newPackets: ValidatedSyncPacket[] = [];
  for (const pkt of epochMatching) {
    const existingSender = existingSenderByPacketId.get(pkt.packetId);
    if (existingSender === undefined) {
      newPackets.push(pkt);
    } else if (existingSender === authDevice.deviceId) {
      acceptedOpIds.push(pkt.packetId);
    } else {
      rejectedOpIds.push({ opId: pkt.packetId, reason: 'packet_id_conflict' });
    }
  }

  if (newPackets.length === 0) {
    return jsonResponse(
      {
        acceptedOpIds,
        rejectedOpIds,
        currentKeyEpoch: authDevice.currentKeyEpoch,
        deliveredTo: 0,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  // Resolve all other active (non-revoked) devices in the group for fanout.
  const recipientsResult = await env.DB.prepare(
    `SELECT device_id FROM devices
     WHERE group_id = ? AND revoked_at IS NULL AND device_id != ?`
  )
    .bind(authDevice.groupId, authDevice.deviceId)
    .all<{ device_id: string }>();
  const recipientIds = recipientsResult.results.map((r) => r.device_id);

  // If no other active devices exist yet, accept without storing dead ciphertext.
  if (recipientIds.length === 0) {
    for (const pkt of newPackets) {
      acceptedOpIds.push(pkt.packetId);
    }
    return jsonResponse(
      {
        acceptedOpIds,
        rejectedOpIds,
        currentKeyEpoch: authDevice.currentKeyEpoch,
        deliveredTo: 0,
      },
      200,
      corsOrigin,
      isHttps
    );
  }

  // Enforce per-group pending encrypted mailbox storage quota (25 MB).
  const incomingBytes = newPackets.reduce((sum, p) => sum + p.byteSize, 0);
  const usageRow = await env.DB.prepare(
    'SELECT COALESCE(SUM(byte_size), 0) AS total_bytes FROM packets WHERE group_id = ? AND expires_at > ?'
  )
    .bind(authDevice.groupId, nowMs)
    .first<{ total_bytes: number }>();

  const currentBytes = Number(usageRow?.total_bytes ?? 0);
  if (currentBytes + incomingBytes > MAX_GROUP_MAILBOX_BYTES) {
    throw new ApiError(
      507,
      'storage_quota_exceeded',
      'Pending encrypted mailbox quota exceeded for this sync group.'
    );
  }

  const expiresAt = nowMs + PACKET_RETENTION_TTL_MS;
  const contendedPackets: ValidatedSyncPacket[] = [];
  let insertedNewCount = 0;

  const buildPacketInsert = (pkt: ValidatedSyncPacket): D1PreparedStatement =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO packets (
        group_id, packet_id, sender_device_id, device_seq, key_epoch,
        iv, ciphertext, aad, byte_size, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      pkt.groupId,
      pkt.packetId,
      pkt.senderDeviceId,
      pkt.deviceSeq,
      pkt.keyEpoch,
      pkt.iv,
      pkt.ciphertext,
      pkt.aad,
      pkt.byteSize,
      nowMs,
      expiresAt
    );

  const buildDeliveryInsert = (
    pkt: ValidatedSyncPacket,
    recipientId: string
  ): D1PreparedStatement =>
    // Only create delivery rows when the stored packet actually belongs to this sender.
    env.DB.prepare(
      `INSERT OR IGNORE INTO packet_deliveries (
        group_id, packet_id, recipient_device_id, created_at
      )
      SELECT ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM packets
        WHERE group_id = ? AND packet_id = ? AND sender_device_id = ?
      )`
    ).bind(
      pkt.groupId,
      pkt.packetId,
      recipientId,
      nowMs,
      pkt.groupId,
      pkt.packetId,
      pkt.senderDeviceId
    );

  const flushAtomicFanoutBatch = async (
    stmts: D1PreparedStatement[],
    insertMeta: Array<{ pkt: ValidatedSyncPacket; stmtIdx: number }>
  ): Promise<void> => {
    if (stmts.length === 0) return;
    const results = await env.DB.batch(stmts);
    for (const { pkt, stmtIdx } of insertMeta) {
      if ((results[stmtIdx]?.meta.changes ?? 0) === 1) {
        acceptedOpIds.push(pkt.packetId);
        insertedNewCount += 1;
      } else {
        contendedPackets.push(pkt);
      }
    }
  };

  // Bound every db.batch() invocation to MAX_FANOUT_STATEMENTS_PER_BATCH statements.
  // Each packet's INSERT + all its delivery rows commit atomically together in the same batch
  // when (1 + recipientIds.length) fits in one batch; if a pre-existing oversized group ever
  // exceeds that, insert the packet first and fan out deliveries in bounded chunks before ACKing.
  const stmtsPerPacket = 1 + recipientIds.length;
  if (stmtsPerPacket <= MAX_FANOUT_STATEMENTS_PER_BATCH) {
    let currentBatch: D1PreparedStatement[] = [];
    let currentInsertMeta: Array<{ pkt: ValidatedSyncPacket; stmtIdx: number }> = [];

    for (const pkt of newPackets) {
      if (
        currentBatch.length > 0 &&
        currentBatch.length + stmtsPerPacket > MAX_FANOUT_STATEMENTS_PER_BATCH
      ) {
        await flushAtomicFanoutBatch(currentBatch, currentInsertMeta);
        currentBatch = [];
        currentInsertMeta = [];
      }
      const stmtIdx = currentBatch.length;
      currentBatch.push(buildPacketInsert(pkt));
      currentInsertMeta.push({ pkt, stmtIdx });
      for (const recipientId of recipientIds) {
        currentBatch.push(buildDeliveryInsert(pkt, recipientId));
      }
    }

    await flushAtomicFanoutBatch(currentBatch, currentInsertMeta);
  } else {
    for (const pkt of newPackets) {
      const insertRes = await env.DB.batch([buildPacketInsert(pkt)]);
      const inserted = (insertRes[0]?.meta.changes ?? 0) === 1;
      if (!inserted) {
        contendedPackets.push(pkt);
        continue;
      }
      for (const recipientChunk of chunkArray(recipientIds, MAX_FANOUT_STATEMENTS_PER_BATCH)) {
        await env.DB.batch(recipientChunk.map((recipientId) => buildDeliveryInsert(pkt, recipientId)));
      }
      // Only acknowledge after every recipient delivery chunk has committed.
      acceptedOpIds.push(pkt.packetId);
      insertedNewCount += 1;
    }
  }

  // Resolve concurrent insert races by checking the actual persisted sender_device_id.
  if (contendedPackets.length > 0) {
    const contendedSenders = new Map<string, string>();
    for (const chunk of chunkArray(contendedPackets.map((p) => p.packetId), D1_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const found = await env.DB.prepare(
        `SELECT packet_id, sender_device_id FROM packets
         WHERE group_id = ? AND packet_id IN (${placeholders})`
      )
        .bind(authDevice.groupId, ...chunk)
        .all<{ packet_id: string; sender_device_id: string }>();
      for (const row of found.results) {
        contendedSenders.set(row.packet_id, row.sender_device_id);
      }
    }
    for (const pkt of contendedPackets) {
      const winnerSender = contendedSenders.get(pkt.packetId);
      if (winnerSender === authDevice.deviceId) {
        acceptedOpIds.push(pkt.packetId);
      } else {
        rejectedOpIds.push({ opId: pkt.packetId, reason: 'packet_id_conflict' });
      }
    }
  }

  return jsonResponse(
    {
      acceptedOpIds,
      rejectedOpIds,
      currentKeyEpoch: authDevice.currentKeyEpoch,
      deliveredTo: insertedNewCount > 0 ? recipientIds.length : 0,
    },
    200,
    corsOrigin,
    isHttps
  );
}

interface PulledPacketRow {
  packet_id: string;
  group_id: string;
  sender_device_id: string;
  device_seq: number;
  key_epoch: number;
  iv: string;
  ciphertext: string;
  aad: string;
}

export async function handleSyncPull(
  request: Request,
  env: Env,
  url: URL,
  corsOrigin: string | null,
  isHttps: boolean,
  nowMs: number
): Promise<Response> {
  await enforceEdgeRateLimit(request, env, 'sync');
  const authDevice = await authenticateMemberDevice({
    request,
    env,
    pathname: url.pathname,
    rawBody: '',
    nowMs,
  });

  const rawLimit = url.searchParams.get('limit');
  let limit = MAX_PULL_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new ApiError(400, 'invalid_limit', 'limit must be a positive integer.');
    }
    limit = Math.min(MAX_PULL_LIMIT, Math.max(1, Number(rawLimit)));
  }

  // Downloading NEVER deletes rows — deliveries remain until explicit POST /v1/sync/ack.
  const rows = await env.DB.prepare(
    `SELECT p.packet_id, p.group_id, p.sender_device_id, p.device_seq,
            p.key_epoch, p.iv, p.ciphertext, p.aad
     FROM packet_deliveries pd
     INNER JOIN packets p
       ON p.group_id = pd.group_id AND p.packet_id = pd.packet_id
     WHERE pd.recipient_device_id = ?
       AND pd.group_id = ?
       AND p.expires_at > ?
     ORDER BY pd.created_at ASC, p.device_seq ASC
     LIMIT ?`
  )
    .bind(authDevice.deviceId, authDevice.groupId, nowMs, limit + 1)
    .all<PulledPacketRow>();

  const hasMore = rows.results.length > limit;
  const page = hasMore ? rows.results.slice(0, limit) : rows.results;

  return jsonResponse(
    {
      packets: page.map((r) => ({
        v: 1,
        packetId: r.packet_id,
        groupId: r.group_id,
        senderDeviceId: r.sender_device_id,
        deviceSeq: r.device_seq,
        keyEpoch: r.key_epoch,
        iv: r.iv,
        ciphertext: r.ciphertext,
        aad: r.aad,
      })),
      hasMore,
      retentionGap: authDevice.retentionGapAt !== null,
      currentKeyEpoch: authDevice.currentKeyEpoch,
    },
    200,
    corsOrigin,
    isHttps
  );
}

export async function handleSyncAck(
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

  const clearRetentionGap = body.clearRetentionGap === true;
  const packetIds = validateAckPacketIds(body.packetIds, clearRetentionGap);

  const statements: D1PreparedStatement[] = [];
  const deleteStartIndices: number[] = [];
  const packetDeleteIndices: number[] = [];

  for (const chunk of chunkArray(packetIds, D1_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(', ');
    deleteStartIndices.push(statements.length);
    statements.push(
      env.DB.prepare(
        `DELETE FROM packet_deliveries
         WHERE group_id = ?
           AND recipient_device_id = ?
           AND packet_id IN (${placeholders})`
      ).bind(authDevice.groupId, authDevice.deviceId, ...chunk)
    );
    packetDeleteIndices.push(statements.length);
    statements.push(
      env.DB.prepare(
        `DELETE FROM packets
         WHERE group_id = ?
           AND packet_id IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM packet_deliveries pd
             WHERE pd.group_id = packets.group_id
               AND pd.packet_id = packets.packet_id
           )`
      ).bind(authDevice.groupId, ...chunk)
    );
  }

  if (clearRetentionGap) {
    statements.push(
      env.DB.prepare('UPDATE devices SET retention_gap_at = NULL WHERE device_id = ?').bind(
        authDevice.deviceId
      )
    );
  }

  if (statements.length === 0) {
    return jsonResponse(
      { ackedCount: 0, deletedPacketsCount: 0 },
      200,
      corsOrigin,
      isHttps
    );
  }

  const results = await env.DB.batch(statements);
  let ackedCount = 0;
  let deletedPacketsCount = 0;
  for (const idx of deleteStartIndices) {
    ackedCount += results[idx]?.meta.changes ?? 0;
  }
  for (const idx of packetDeleteIndices) {
    deletedPacketsCount += results[idx]?.meta.changes ?? 0;
  }

  return jsonResponse(
    { ackedCount, deletedPacketsCount },
    200,
    corsOrigin,
    isHttps
  );
}
