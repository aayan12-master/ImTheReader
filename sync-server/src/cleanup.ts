import {
  CLEANUP_DELETE_BATCH_LIMIT,
  INACTIVE_SOLO_GROUP_RETENTION_TTL_MS,
  REVOKED_DEVICE_RETENTION_TTL_MS,
  type Env,
} from './env.ts';

export interface CleanupSummary {
  expiredPairingsDeleted: number;
  expiredNoncesDeleted: number;
  expiredRateLimitsDeleted: number;
  devicesFlaggedRetentionGap: number;
  expiredPacketsDeleted: number;
  orphanedPacketsDeleted: number;
  revokedDevicesDeleted: number;
  inactiveGroupsDeleted: number;
}

/**
 * Hourly cron cleanup executed by Cloudflare Workers `scheduled()` handler.
 * Runs atomically in a single `db.batch()` call (counts as 1 D1 query on Free tier).
 * Every DELETE is bounded by `CLEANUP_DELETE_BATCH_LIMIT` so maintenance cannot trigger
 * D1 batch or Worker CPU exhaustion; repeated runs safely drain any remaining backlog.
 */
export async function runCleanup(
  env: Env,
  nowMs: number = Date.now(),
  batchLimit: number = CLEANUP_DELETE_BATCH_LIMIT
): Promise<CleanupSummary> {
  const safeLimit = Math.max(1, Math.min(CLEANUP_DELETE_BATCH_LIMIT, Math.trunc(batchLimit)));
  const revokedCutoff = nowMs - REVOKED_DEVICE_RETENTION_TTL_MS;
  const inactiveGroupCutoff = nowMs - INACTIVE_SOLO_GROUP_RETENTION_TTL_MS;

  const results = await env.DB.batch([
    // 1. Expired pairing slots (bounded)
    env.DB.prepare(
      `DELETE FROM pairings
       WHERE pairing_id IN (
         SELECT pairing_id FROM pairings WHERE expires_at <= ? LIMIT ?
       )`
    ).bind(nowMs, safeLimit),
    // 2. Stale replay-protection nonces (bounded)
    env.DB.prepare(
      `DELETE FROM request_nonces
       WHERE rowid IN (
         SELECT rowid FROM request_nonces WHERE expires_at <= ? LIMIT ?
       )`
    ).bind(nowMs, safeLimit),
    // 3. Stale HMAC-IP rate-limit buckets (bounded)
    env.DB.prepare(
      `DELETE FROM ip_rate_limits
       WHERE bucket_key IN (
         SELECT bucket_key FROM ip_rate_limits WHERE window_end <= ? LIMIT ?
       )`
    ).bind(nowMs, safeLimit),
    // 4. Flag active devices that had un-ACKed expired deliveries before deleting them
    env.DB.prepare(
      `UPDATE devices
       SET retention_gap_at = ?
       WHERE revoked_at IS NULL
         AND retention_gap_at IS NULL
         AND device_id IN (
           SELECT DISTINCT pd.recipient_device_id
           FROM packet_deliveries pd
           INNER JOIN packets p
             ON p.group_id = pd.group_id AND p.packet_id = pd.packet_id
           WHERE p.expires_at <= ?
         )`
    ).bind(nowMs, nowMs),
    // 5. Delete expired packet deliveries explicitly before deleting packets (bounded)
    env.DB.prepare(
      `DELETE FROM packet_deliveries
       WHERE rowid IN (
         SELECT pd.rowid
         FROM packet_deliveries pd
         INNER JOIN packets p
           ON p.group_id = pd.group_id AND p.packet_id = pd.packet_id
         WHERE p.expires_at <= ?
         LIMIT ?
       )`
    ).bind(nowMs, safeLimit),
    // 6. Delete expired encrypted packets that have no remaining delivery rows (bounded)
    env.DB.prepare(
      `DELETE FROM packets
       WHERE rowid IN (
         SELECT p.rowid
         FROM packets p
         WHERE p.expires_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM packet_deliveries pd
             WHERE pd.group_id = p.group_id AND pd.packet_id = p.packet_id
           )
         LIMIT ?
       )`
    ).bind(nowMs, safeLimit),
    // 7. Safety belt: prune any orphaned packets with zero delivery rows remaining (bounded)
    env.DB.prepare(
      `DELETE FROM packets
       WHERE rowid IN (
         SELECT p.rowid
         FROM packets p
         WHERE NOT EXISTS (
           SELECT 1 FROM packet_deliveries pd
           WHERE pd.group_id = p.group_id AND pd.packet_id = p.packet_id
         )
         LIMIT ?
       )`
    ).bind(safeLimit),
    // 8. Delete old revoked device rows past retention period (90d), only when no
    //    pairings, un-ACKed deliveries, or sender-owned mailbox packets still reference them.
    env.DB.prepare(
      `DELETE FROM devices
       WHERE device_id IN (
         SELECT d.device_id
         FROM devices d
         WHERE d.revoked_at IS NOT NULL
           AND d.revoked_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM pairings p
             WHERE p.group_id = d.group_id
               AND (p.initiator_device_id = d.device_id OR p.claimer_device_id = d.device_id)
           )
           AND NOT EXISTS (
             SELECT 1 FROM packet_deliveries pd
             WHERE pd.group_id = d.group_id AND pd.recipient_device_id = d.device_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM packets pkt
             WHERE pkt.group_id = d.group_id AND pkt.sender_device_id = d.device_id
           )
         LIMIT ?
       )`
    ).bind(revokedCutoff, safeLimit),
    // 9. Delete genuinely expired, inactive single-device groups (and orphaned empty groups)
    //    with zero pairings and zero packets. `devices` cascades cleanly via ON DELETE CASCADE.
    env.DB.prepare(
      `DELETE FROM groups
       WHERE group_id IN (
         SELECT g.group_id
         FROM groups g
         WHERE g.updated_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM pairings p WHERE p.group_id = g.group_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM packets pkt WHERE pkt.group_id = g.group_id
           )
           AND (
             (SELECT COUNT(*) FROM devices d WHERE d.group_id = g.group_id) = 0
             OR (
               (SELECT COUNT(*) FROM devices d WHERE d.group_id = g.group_id) = 1
               AND EXISTS (
                 SELECT 1 FROM devices d
                 WHERE d.group_id = g.group_id
                   AND d.created_at <= ?
                   AND d.last_seen_at <= ?
               )
             )
           )
         LIMIT ?
       )`
    ).bind(inactiveGroupCutoff, inactiveGroupCutoff, inactiveGroupCutoff, safeLimit),
  ]);

  return {
    expiredPairingsDeleted: results[0]?.meta.changes ?? 0,
    expiredNoncesDeleted: results[1]?.meta.changes ?? 0,
    expiredRateLimitsDeleted: results[2]?.meta.changes ?? 0,
    devicesFlaggedRetentionGap: results[3]?.meta.changes ?? 0,
    expiredPacketsDeleted: results[5]?.meta.changes ?? 0,
    orphanedPacketsDeleted: results[6]?.meta.changes ?? 0,
    revokedDevicesDeleted: results[7]?.meta.changes ?? 0,
    inactiveGroupsDeleted: results[8]?.meta.changes ?? 0,
  };
}
