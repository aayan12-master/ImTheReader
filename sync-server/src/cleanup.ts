import type { Env } from './env.ts';

export interface CleanupSummary {
  expiredPairingsDeleted: number;
  expiredNoncesDeleted: number;
  expiredRateLimitsDeleted: number;
  devicesFlaggedRetentionGap: number;
  expiredPacketsDeleted: number;
  orphanedPacketsDeleted: number;
}

/**
 * Hourly cron cleanup executed by Cloudflare Workers `scheduled()` handler.
 * Runs atomically in a single `db.batch()` call (counts as 1 D1 query on Free tier).
 */
export async function runCleanup(env: Env, nowMs: number = Date.now()): Promise<CleanupSummary> {
  const results = await env.DB.batch([
    // 1. Expired pairing slots
    env.DB.prepare('DELETE FROM pairings WHERE expires_at <= ?').bind(nowMs),
    // 2. Stale replay-protection nonces
    env.DB.prepare('DELETE FROM request_nonces WHERE expires_at <= ?').bind(nowMs),
    // 3. Stale HMAC-IP rate-limit buckets
    env.DB.prepare('DELETE FROM ip_rate_limits WHERE window_end <= ?').bind(nowMs),
    // 4. Flag active devices that had un-ACKed expired deliveries before deleting them
    env.DB.prepare(
      `UPDATE devices
       SET retention_gap_at = ?
       WHERE revoked_at IS NULL
         AND device_id IN (
           SELECT DISTINCT pd.recipient_device_id
           FROM packet_deliveries pd
           INNER JOIN packets p
             ON p.group_id = pd.group_id AND p.packet_id = pd.packet_id
           WHERE p.expires_at <= ?
         )`
    ).bind(nowMs, nowMs),
    // 5. Delete expired packet deliveries explicitly before deleting packets
    env.DB.prepare(
      `DELETE FROM packet_deliveries
       WHERE EXISTS (
         SELECT 1 FROM packets p
         WHERE p.group_id = packet_deliveries.group_id
           AND p.packet_id = packet_deliveries.packet_id
           AND p.expires_at <= ?
       )`
    ).bind(nowMs),
    // 6. Delete expired encrypted packets
    env.DB.prepare('DELETE FROM packets WHERE expires_at <= ?').bind(nowMs),
    // 7. Safety belt: prune any orphaned packets with zero delivery rows remaining
    env.DB.prepare(
      `DELETE FROM packets
       WHERE NOT EXISTS (
         SELECT 1 FROM packet_deliveries pd
         WHERE pd.group_id = packets.group_id AND pd.packet_id = packets.packet_id
       )`
    ),
  ]);

  return {
    expiredPairingsDeleted: results[0]?.meta.changes ?? 0,
    expiredNoncesDeleted: results[1]?.meta.changes ?? 0,
    expiredRateLimitsDeleted: results[2]?.meta.changes ?? 0,
    devicesFlaggedRetentionGap: results[3]?.meta.changes ?? 0,
    expiredPacketsDeleted: results[5]?.meta.changes ?? 0,
    orphanedPacketsDeleted: results[6]?.meta.changes ?? 0,
  };
}
